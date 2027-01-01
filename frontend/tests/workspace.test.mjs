import assert from 'node:assert/strict';
import { test } from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { loadTsModule } from './loadTsModule.mjs';

const cfg = {id: 'CAN1', interface:'pcan', hardware_channel:'PCAN_USBBUS1', enabled:true, bitrate:500000,
  fd:false, dbc_ids:[], simulator_profile:'none'};
const status = {running:true, channels:{CAN1:{status:'connected', rx_count:4, tx_count:1, fps:5}}};
const row = {id:'msg_1', channel:'CAN1', arbitration_id:0x100, mode:'raw', data_hex:'11', periodic:true, period_ms:100};

test('physical confirmation cannot outlive a changed payload, target, mode or connection', async () => {
  const {findConflictingActiveJob} = await loadTsModule('src/utils/txMessageList.ts');
  const {planStart, planSignature} = await loadTsModule('src/utils/txBatch.ts');
  const plan = (message,channel,engine) =>
    planStart([row.id],{definitions:[message],channels:{CAN1:channel},status:engine,jobs:[]});
  const shown = plan(row,cfg,status);
  assert.equal(shown.items.length,1);
  assert.equal(planSignature(plan({...row},{...cfg},status)),planSignature(shown));
  for (const [message,channel,engine] of [
    [{...row,data_hex:'AA'},cfg,status],
    [row,{...cfg,hardware_channel:'PCAN_USBBUS2'},status],
    [row,{...cfg,listen_only:true},status],
    [row,cfg,{...status,running:false}],
    [row,cfg,{...status,channels:{CAN1:{status:'error'}}}],
  ]) assert.notEqual(planSignature(plan(message,channel,engine)),planSignature(shown));
  const active = {...row,active:true,job_id:'job_1'};
  assert.equal(findConflictingActiveJob({...row,is_fd:true},[active]), active);
  assert.equal(findConflictingActiveJob({...row,is_extended:true},[active]), null);
});

test('opening a project validates trace filters and chart values before changing state', async () => {
  const {validateProjectView} = await loadTsModule('src/components/ProjectControls.tsx');
  const {DEFAULT_GRAPHICS_SETTINGS} = await loadTsModule('src/components/graphicsConfig.ts');
  const {initialFilters} = await loadTsModule('src/components/TraceWindow.tsx');
  const plot = {key:'CAN1.Motor.Speed',label:'Speed',unit:'rpm',axis:'Y2',pane:2,visible:false,color:'#ab1234'};
  const view = {query:'Speed', channel:'CAN1', display:'scroll', filters:{...initialFilters,canIdFilter:'0x100'},
    plots:[plot], graphics:DEFAULT_GRAPHICS_SETTINGS};
  validateProjectView(view);
  assert.throws(() => validateProjectView({...view,plots:[{...plot,yMin:'bad'}]}));
  assert.throws(() => validateProjectView({...view,filters:{...initialFilters,dirFilter:'invalid'}}));
  assert.throws(() => validateProjectView({...view,graphics:null}));
});

test('statistics separate RX timing warnings by format and channel, with visible error history', async () => {
  const {BusStatistics, timingAlerts} = await loadTsModule('src/components/BusStatistics.tsx');
  const rx = {...row, direction:'Rx', count:8, age_ms:400, state:'missing', is_extended:false, hz:0};
  const messages = [rx,{...rx,is_extended:true,state:'late'}, {...rx,channel:'CAN2'}, {...rx,direction:'Tx',state:null}];
  assert.equal(timingAlerts(messages).size,3);
  const markup = renderToStaticMarkup(React.createElement(BusStatistics, {
    channels:{CAN1:cfg}, status, error:'', snapshot:{messages,errors:[{timestamp:100,channel:'CAN1',message:'Lost adapter'}]},
  }));
  for (const value of ['0x100','0x00000100','MISSING','LATE','Lost adapter']) assert.ok(markup.includes(value));
});

test('hardware manager shows only the failed running PCAN channel as reconnectable',async () => {
  const {BusConfigPanel} = await loadTsModule('src/components/BusConfigPanel.tsx');
  const render = (running,connection) => renderToStaticMarkup(React.createElement(BusConfigPanel,{
    channels:{CAN1:cfg}, interfaces:[],dbcs:[],status:{running,channels:{CAN1:{status:connection}}},
  }));
  assert.match(render(true,'error'), /Reconnect CAN1/);
  assert.doesNotMatch(render(false,'error'), /Reconnect CAN1/);
  assert.doesNotMatch(render(true,'connected'), /Reconnect CAN1/);
});
