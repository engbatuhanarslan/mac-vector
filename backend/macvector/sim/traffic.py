"""Built-in Automotive CAN + SAE J1939 + Transport Protocol Traffic Simulator.

Generates realistic, physics-correlated CAN traffic over python-can `virtual` buses
so the entire MacVector suite (Trace, Overwrite, Graphics oscilloscope, CANdb++,
J1939 PGN & BAM/RTS-CTS multi-packet Transport Protocol) can be tested and
demonstrated out-of-the-box without physical CAN hardware.
"""

from __future__ import annotations

import asyncio
import math
import struct
import time
from typing import Literal

import can

from ..j1939.decoder import (
    PGN_TP_CM,
    PGN_TP_DT,
    TP_CTRL_BAM,
    TP_CTRL_CTS,
    TP_CTRL_EOM_ACK,
    TP_CTRL_RTS,
    build_j1939_id,
)
from ..timing import sleep_for


def _clamp(val: float, lo: float, hi: float) -> float:
    return max(lo, min(hi, val))


class AutomotiveTrafficSimulator:
    """Asynchronous virtual CAN traffic generator for EV Powertrain & Heavy-Duty J1939."""

    def __init__(
        self,
        virtual_channel: str,
        profile: Literal["ev_powertrain", "j1939_fleet", "mixed"] = "ev_powertrain",
    ) -> None:
        self.virtual_channel = virtual_channel
        self.profile = profile
        self._bus: can.BusABC | None = None
        self._tasks: list[asyncio.Task[None]] = []
        self._running = False
        self._t0 = time.monotonic()

    async def start(self) -> None:
        if self._running:
            return
        self._bus = can.Bus(
            interface="virtual",
            channel=self.virtual_channel,
            receive_own_messages=False,
        )
        self._running = True
        self._t0 = time.monotonic()

        if self.profile in ("ev_powertrain", "mixed"):
            self._tasks.append(asyncio.create_task(self._loop_ev_fast()))
            self._tasks.append(asyncio.create_task(self._loop_ev_bms()))
        if self.profile in ("j1939_fleet", "mixed"):
            self._tasks.append(asyncio.create_task(self._loop_j1939_fast()))
            self._tasks.append(asyncio.create_task(self._loop_j1939_slow()))
            self._tasks.append(asyncio.create_task(self._loop_j1939_tp()))

    async def stop(self) -> None:
        self._running = False
        for t in self._tasks:
            t.cancel()
        if self._tasks:
            await asyncio.gather(*self._tasks, return_exceptions=True)
        self._tasks.clear()
        if self._bus is not None:
            try:
                self._bus.shutdown()
            except Exception:
                pass
            self._bus = None

    def _send(self, arbitration_id: int, data: bytes, is_extended: bool = False) -> None:
        if not self._running or self._bus is None:
            return
        msg = can.Message(
            arbitration_id=arbitration_id,
            data=data,
            is_extended_id=is_extended,
            timestamp=time.time(),
        )
        try:
            self._bus.send(msg)
        except Exception:
            pass

    async def _loop_ev_fast(self) -> None:
        """20 ms (50 Hz) loop for VCU_DriveCommand (0x100), Inverter_Status (0x110), ABS_WheelSpeeds (0x300)."""
        alive = 0
        while self._running:
            t = time.monotonic() - self._t0
            # Smooth drive cycle: 0 -> 135 km/h acceleration, cruise, regenerative braking
            phase = (t % 24.0) / 24.0
            speed_kmh = _clamp(68.0 + 55.0 * math.sin(2.0 * math.pi * phase - 0.8), 0.0, 145.0)
            accel_pct = _clamp(45.0 + 42.0 * math.cos(2.0 * math.pi * phase), 0.0, 100.0)
            brake_pct = _clamp(-38.0 * math.cos(2.0 * math.pi * phase), 0.0, 65.0)
            torque_nm = _clamp((accel_pct * 3.8) - (brake_pct * 3.2), -220.0, 410.0)
            gear = 3 if speed_kmh > 1.0 else 0  # Drive vs Park
            drive_mode = 2 if torque_nm > 260 else 1  # Track vs Normal
            cruise = 1 if (75.0 <= speed_kmh <= 115.0 and brake_pct < 1.0) else 0
            alive = (alive + 1) & 0x0F
            regen_lvl = 2

            # 0x100 VCU_DriveCommand
            b0 = (gear & 0x0F) | ((drive_mode & 0x07) << 4) | ((cruise & 0x01) << 7)
            b1 = int(round(accel_pct / 0.4)) & 0xFF
            b2 = int(round(brake_pct / 0.4)) & 0xFF
            tq_raw = int(round(torque_nm / 0.1))
            b5 = (alive & 0x0F) | ((regen_lvl & 0x0F) << 4)
            vcu_payload = struct.pack("<BBBhBBH", b0, b1, b2, tq_raw, b5, 0, 0)[:8]
            self._send(0x100, vcu_payload, is_extended=False)

            # 0x110 Inverter_Status
            motor_rpm = int(round(speed_kmh * 82.5))
            actual_tq_raw = int(round((torque_nm * 0.97 + 4.0 * math.sin(t * 7.0)) / 0.1))
            inv_temp_raw = int(round((48.0 + 12.0 * math.sin(t * 0.25)) + 40)) & 0xFF
            mot_temp_raw = int(round((64.0 + 15.0 * math.sin(t * 0.18)) + 40)) & 0xFF
            phase_curr_raw = int(round(_clamp(abs(torque_nm) * 1.35 + 12.0, 0.0, 700.0) / 0.1)) & 0xFFFF
            inv_payload = struct.pack("<hhBBH", motor_rpm, actual_tq_raw, inv_temp_raw, mot_temp_raw, phase_curr_raw)
            self._send(0x110, inv_payload, is_extended=False)

            # 0x300 ABS_WheelSpeeds (Motorola Big-Endian uint16 * 0.01 km/h)
            fl = int(round(_clamp(speed_kmh * (1.0 + 0.005 * math.sin(t * 2.1)), 0, 300) / 0.01))
            fr = int(round(_clamp(speed_kmh * (1.0 - 0.005 * math.sin(t * 2.1)), 0, 300) / 0.01))
            rl = int(round(_clamp(speed_kmh * 0.998, 0, 300) / 0.01))
            rr = int(round(_clamp(speed_kmh * 1.002, 0, 300) / 0.01))
            abs_payload = struct.pack(">HHHH", fl, fr, rl, rr)
            self._send(0x300, abs_payload, is_extended=False)

            await asyncio.sleep(0.025)

    async def _loop_ev_bms(self) -> None:
        """60 ms loop for BMS_PackTelemetry (0x200) and multiplexed BMS_CellMuxDiag (0x210)."""
        mux_bank = 0
        while self._running:
            t = time.monotonic() - self._t0
            pack_curr_a = 140.0 * math.sin(t * 0.45) + 35.0
            pack_volt_v = 792.0 - 0.06 * pack_curr_a + 3.0 * math.cos(t * 0.15)
            soc_pct = _clamp(78.5 - (t * 0.01) % 30.0, 20.0, 95.0)
            max_cell_c = int(round(34.0 + 3.0 * math.sin(t * 0.2) + 40)) & 0xFF
            min_cell_c = int(round(31.0 + 2.5 * math.sin(t * 0.2) + 40)) & 0xFF
            contactor = 2  # Closed
            iso_ok = 1
            b7 = (contactor & 0x0F) | ((iso_ok & 0x01) << 4)
            bms_payload = struct.pack(
                "<HhBBBB",
                int(round(pack_volt_v / 0.05)),
                int(round(pack_curr_a / 0.1)),
                int(round(soc_pct / 0.5)) & 0xFF,
                max_cell_c,
                min_cell_c,
                b7,
            )
            self._send(0x200, bms_payload, is_extended=False)

            # 0x210 Multiplexed cell voltages (alternates m0 and m1)
            base_mv = int(round((pack_volt_v / 198.0) * 1000.0))
            c1 = _clamp(base_mv + int(4 * math.sin(t + mux_bank)), 3200, 4200)
            c2 = _clamp(base_mv - int(3 * math.cos(t + mux_bank)), 3200, 4200)
            c3 = _clamp(base_mv + int(2 * math.sin(2 * t + mux_bank)), 3200, 4200)
            mux_payload = struct.pack("<BHHHB", mux_bank, int(c1), int(c2), int(c3), 0)
            self._send(0x210, mux_payload, is_extended=False)
            mux_bank = 1 - mux_bank

            await asyncio.sleep(0.060)

    async def _loop_j1939_fast(self) -> None:
        """30 ms loop for J1939 EEC1 (PGN 61444 / 0x0CF00400), ETC1 (PGN 61443 / 0x0CF00303), CCVS1 (PGN 65265)."""
        tick = 0
        while self._running:
            t = time.monotonic() - self._t0
            rpm = _clamp(1380.0 + 520.0 * math.sin(t * 0.45) + 45.0 * math.sin(t * 3.1), 650.0, 2250.0)
            demand_tq = int(round(_clamp(58.0 + 34.0 * math.sin(t * 0.45), -20.0, 100.0) + 125)) & 0xFF
            actual_tq = int(round(_clamp(55.0 + 33.0 * math.sin(t * 0.45 - 0.1), -20.0, 100.0) + 125)) & 0xFF
            tq_mode = 2 if (1250 <= rpm <= 1650) else 1  # CruiseControl vs AcceleratorPedal
            rpm_raw = int(round(rpm / 0.125)) & 0xFFFF

            # EEC1: 0x0CF00400
            eec1 = struct.pack(
                "<BBBHBBB",
                (tq_mode & 0x0F) | (2 << 4),
                demand_tq,
                actual_tq,
                rpm_raw,
                0x00,
                0x00,
                demand_tq,
            )
            self._send(0x0CF00400, eec1, is_extended=True)

            # ETC1: 0x0CF00303 (SA = 0x03 Transmission_TCM)
            out_shaft_raw = int(round((rpm * 0.72) / 0.125)) & 0xFFFF
            in_shaft_raw = int(round((rpm * 0.99) / 0.125)) & 0xFFFF
            slip_raw = int(round(1.6 / 0.4)) & 0xFF
            etc1 = struct.pack("<BHBHB", 0b00000101, out_shaft_raw, slip_raw, in_shaft_raw, 0xFF)
            self._send(0x0CF00303, etc1, is_extended=True)

            # CCVS1 every 3rd tick (~90 ms): 0x18FEF100 (PGN 65265)
            if tick % 3 == 0:
                veh_speed_kmh = _clamp((rpm - 550.0) * 0.062, 0.0, 115.0)
                speed_raw = int(round(veh_speed_kmh / 0.00390625)) & 0xFFFF
                cruise_active = 1 if tq_mode == 2 else 0
                brake_sw = 1 if veh_speed_kmh < 15.0 else 0
                b3 = (cruise_active & 0x03) | (1 << 2) | ((brake_sw & 0x03) << 4)
                ccvs1 = struct.pack("<BHBBBBB", 0x00, speed_raw, b3, 0x00, 88, 0xFF, 0xFF)
                self._send(0x18FEF100, ccvs1, is_extended=True)

            tick += 1
            await asyncio.sleep(0.030)

    async def _loop_j1939_slow(self) -> None:
        """450 ms loop for ET1 (PGN 65262 / 0x18FEEE00) & EFL_P1 (PGN 65263 / 0x18FEEF00)."""
        while self._running:
            t = time.monotonic() - self._t0
            coolant_raw = int(round(88.0 + 4.0 * math.sin(t * 0.12) + 40)) & 0xFF
            fuel_t_raw = int(round(42.0 + 2.0 * math.sin(t * 0.1) + 40)) & 0xFF
            oil_t_raw = int(round((97.5 + 5.0 * math.sin(t * 0.11) + 273.0) / 0.03125)) & 0xFFFF
            turbo_t_raw = int(round((145.0 + 10.0 * math.sin(t * 0.18) + 273.0) / 0.03125)) & 0xFFFF
            intercooler_raw = int(round(38.0 + 40)) & 0xFF
            et1 = struct.pack("<BBHHBB", coolant_raw, fuel_t_raw, oil_t_raw, turbo_t_raw, intercooler_raw, 0xFF)
            self._send(0x18FEEE00, et1, is_extended=True)

            fuel_p_raw = int(round(420.0 / 4.0)) & 0xFF
            crank_p_raw = int(round((1.2 + 250.0) / 0.0078125)) & 0xFFFF
            oil_lvl_raw = int(round(92.0 / 0.4)) & 0xFF
            oil_p_raw = int(round((360.0 + 28.0 * math.sin(t * 0.45)) / 4.0)) & 0xFF
            cool_p_raw = int(round(118.0 / 2.0)) & 0xFF
            cool_lvl_raw = int(round(96.0 / 0.4)) & 0xFF
            efl = struct.pack("<BHBBBBB", fuel_p_raw, crank_p_raw, oil_lvl_raw, oil_p_raw, 0xFF, cool_p_raw, cool_lvl_raw)
            self._send(0x18FEEF00, efl, is_extended=True)

            await asyncio.sleep(0.45)

    async def _loop_j1939_tp(self) -> None:
        """Periodically emits both BAM and RTS/CTS multi-packet J1939 Transport Protocol sessions."""
        await asyncio.sleep(0.08)
        cycle = 0
        while self._running:
            # 1) Broadcast BAM session: PGN 65260 (0x0FEEC) VI_FleetIdent (17 bytes, 3 TP.DT packets) from SA 0x21 BodyController
            sa_bam = 0x21
            pgn_vi = 65260  # 0x0FEEC
            wmi = 0x574D49  # 'WMI'
            fleet_unit = 4092 + (cycle % 8)
            model_year = 2026
            serial_no = 90014520 + cycle
            gcw_raw = 4000  # 40,000 kg
            power_raw = 760  # 380 kW
            vi_payload = struct.pack(
                "<BBBHHIBHH",
                wmi & 0xFF,
                (wmi >> 8) & 0xFF,
                (wmi >> 16) & 0xFF,
                fleet_unit,
                model_year,
                serial_no,
                0,
                gcw_raw,
                power_raw,
            )  # 3 + 2 + 2 + 4 + 1 + 2 + 2 = 16 -> pad to 17 bytes
            # Align exactly with DBC start bits:
            # 0|24 WMI, 24|16 FleetUnit, 40|16 ModelYear, 56|32 Serial, 88|16 GCW, 104|16 Power -> 15 bytes + 2 pad = 17 bytes
            vi_payload = (
                wmi.to_bytes(3, "little")
                + struct.pack("<HHIHH", fleet_unit, model_year, serial_no, gcw_raw, power_raw)
                + b"\xFF\xFF"
            )  # exactly 17 bytes

            num_pkts = math.ceil(len(vi_payload) / 7)
            bam_cm_id = build_j1939_id(pgn=PGN_TP_CM, sa=sa_bam, priority=7, da=0xFF)
            bam_cm_data = bytes([
                TP_CTRL_BAM,
                len(vi_payload) & 0xFF,
                (len(vi_payload) >> 8) & 0xFF,
                num_pkts,
                0xFF,
                pgn_vi & 0xFF,
                (pgn_vi >> 8) & 0xFF,
                (pgn_vi >> 16) & 0xFF,
            ])
            self._send(bam_cm_id, bam_cm_data, is_extended=True)
            await asyncio.sleep(0.025)

            bam_dt_id = build_j1939_id(pgn=PGN_TP_DT, sa=sa_bam, priority=7, da=0xFF)
            for seq in range(1, num_pkts + 1):
                chunk = vi_payload[(seq - 1) * 7 : seq * 7].ljust(7, b"\xFF")
                self._send(bam_dt_id, bytes([seq]) + chunk, is_extended=True)
                await asyncio.sleep(0.025)

            await asyncio.sleep(0.6)

            # 2) Peer-to-peer RTS/CTS session: PGN 65251 (0x0FEE3) EC1_EngineConfig (24 bytes, 4 TP.DT packets) SA 0x00 -> DA 0x03
            sa_rts = 0x00
            da_rts = 0x03
            pgn_ec1 = 65251  # 0x0FEE3
            ec1_buf = bytearray(b"\xFF" * 24)
            struct.pack_into("<H", ec1_buf, 0, int(650 / 0.125))      # IdlePoint1: 650 rpm
            ec1_buf[2] = int(15 + 125)                                 # TorqueIdle1: 15 %
            struct.pack_into("<H", ec1_buf, 3, int(1250 / 0.125))     # Point2: 1250 rpm
            ec1_buf[5] = int(88 + 125)                                 # TorquePoint2: 88 %
            struct.pack_into("<H", ec1_buf, 6, int(1850 / 0.125))     # Point3: 1850 rpm
            ec1_buf[8] = int(76 + 125)                                 # TorquePoint3: 76 %
            struct.pack_into("<H", ec1_buf, 16, int(2150 / 0.125))    # HighIdlePoint6: 2150 rpm
            struct.pack_into("<H", ec1_buf, 19, 2650)                  # ReferenceEngineTorque: 2650 Nm
            ec1_payload = bytes(ec1_buf)
            ec1_pkts = math.ceil(len(ec1_payload) / 7)

            rts_id = build_j1939_id(pgn=PGN_TP_CM, sa=sa_rts, priority=7, da=da_rts)
            cts_id = build_j1939_id(pgn=PGN_TP_CM, sa=da_rts, priority=7, da=sa_rts)
            dt_id = build_j1939_id(pgn=PGN_TP_DT, sa=sa_rts, priority=7, da=da_rts)

            self._send(
                rts_id,
                bytes([
                    TP_CTRL_RTS,
                    len(ec1_payload) & 0xFF,
                    0x00,
                    ec1_pkts,
                    ec1_pkts,
                    pgn_ec1 & 0xFF,
                    (pgn_ec1 >> 8) & 0xFF,
                    (pgn_ec1 >> 16) & 0xFF,
                ]),
                is_extended=True,
            )
            await sleep_for(0.015)
            # Peer responds with CTS
            self._send(
                cts_id,
                bytes([
                    TP_CTRL_CTS,
                    ec1_pkts,
                    1,
                    0xFF,
                    0xFF,
                    pgn_ec1 & 0xFF,
                    (pgn_ec1 >> 8) & 0xFF,
                    (pgn_ec1 >> 16) & 0xFF,
                ]),
                is_extended=True,
            )
            await sleep_for(0.015)
            for seq in range(1, ec1_pkts + 1):
                chunk = ec1_payload[(seq - 1) * 7 : seq * 7].ljust(7, b"\xFF")
                self._send(dt_id, bytes([seq]) + chunk, is_extended=True)
                await sleep_for(0.020)
            # Peer sends EndOfMsgAck
            self._send(
                cts_id,
                bytes([
                    TP_CTRL_EOM_ACK,
                    len(ec1_payload) & 0xFF,
                    0x00,
                    ec1_pkts,
                    0xFF,
                    pgn_ec1 & 0xFF,
                    (pgn_ec1 >> 8) & 0xFF,
                    (pgn_ec1 >> 16) & 0xFF,
                ]),
                is_extended=True,
            )

            cycle += 1
            await asyncio.sleep(2.2)
