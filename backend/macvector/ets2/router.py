"""Isolated FastAPI APIRouter for read-only ETS2 telemetry status and lifecycle."""

from __future__ import annotations

import math
from typing import Any

from fastapi import APIRouter, Body, HTTPException
from pydantic import BaseModel, ConfigDict, field_validator

from .receiver import Ets2TelemetryReceiver

MAX_STALE_TIMEOUT_S = 300.0


class Ets2StartRequest(BaseModel):
    """Optional start parameters. Arbitrary socket paths are explicitly forbidden."""

    model_config = ConfigDict(extra="forbid")

    stale_timeout_s: float | None = None

    @field_validator("stale_timeout_s", mode="before")
    @classmethod
    def _reject_bool_timeout(cls, value: Any) -> Any:
        if isinstance(value, bool):
            raise ValueError("stale_timeout_s must be a number, not a boolean")
        return value


def create_ets2_router(receiver: Ets2TelemetryReceiver) -> APIRouter:
    """Create the isolated read-only ETS2 telemetry APIRouter."""
    router = APIRouter(prefix="/api/ets2", tags=["ets2"])

    @router.get("/status")
    async def get_ets2_status() -> dict[str, Any]:
        return receiver.snapshot()

    @router.post("/start")
    async def start_ets2_receiver(
        payload: Ets2StartRequest | None = Body(default=None),
    ) -> dict[str, Any]:
        stale_timeout_s = payload.stale_timeout_s if payload is not None else None
        if stale_timeout_s is not None:
            if (
                isinstance(stale_timeout_s, bool)
                or not math.isfinite(stale_timeout_s)
                or stale_timeout_s <= 0.0
                or stale_timeout_s > MAX_STALE_TIMEOUT_S
            ):
                raise HTTPException(
                    status_code=400,
                    detail=f"stale_timeout_s must be a finite number in (0, {MAX_STALE_TIMEOUT_S}]",
                )
        try:
            return receiver.start(stale_timeout_s=stale_timeout_s)
        except ValueError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc

    @router.post("/stop")
    async def stop_ets2_receiver() -> dict[str, Any]:
        return receiver.stop()

    @router.post("/reset")
    async def reset_ets2_receiver() -> dict[str, Any]:
        return receiver.reset()

    return router
