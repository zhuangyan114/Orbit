import { describe,it,expect,vi } from 'vitest';
import { log } from '../utils/logger';
import { RMLinkTargetChannel } from './rmlink-target-channel';
import { SessionTargetSelector } from './session-target-channel';
import type { RMLinkClient } from '../../clients/rmlink/rmlink-client.mjs';
import {mkdtemp,writeFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';

class ClientModel {
  rttReady=true;
  rttAddress=0x20000400;
  opened=0;closed=0;calls:string[]=[];failed=false;rejectOnce=false;
  images:Array<{data:Buffer;address:number}>=[];
  streamOpens=0;flashError:Error|null=null;flashSignal:AbortSignal|undefined;
  devices=[{device_id:'50787d15a924',paired:true,connected:true}];
  async init() {return {devices:this.devices};}
  async open() {this.opened++;}
  async close() {this.closed++;}
  async target(command:string,params?:{address?:number;byte_length?:number}) {
    this.calls.push(command);if(this.failed)throw new Error('owner lost');
    if(this.rejectOnce){this.rejectOnce=false;throw Object.assign(new Error('invalid register'),{httpStatus:400,errorCode:'InvalidRequest'});}
    if(command==='read_memory' && params?.address===this.rttAddress) {
      const header=Buffer.alloc(24);
      if(this.rttReady) {
        header.write('SEGGER RTT');
        header.writeUInt32LE(3,16);
        header.writeUInt32LE(3,20);
      }
      return {data:header.subarray(0,params.byte_length).toString('hex')};
    }
    if(command==='read_memory')return {data:'78563412'};
    if(command==='state')return {state:'Running'};
    if(command==='halt' || command==='step')return {command,dhcsr:0x30003};
    if(command==='run')return {command,dhcsr:0x10001};
    if(command==='read_register')return {value:0x08000100};
    return {};
  }
  async subscribe() {return {subscription_id:3,capture_id:1};}
  async unsubscribe() {}
  async flashImage(data:Uint8Array,address:number,signal?:AbortSignal,options?:{sectorPipeline?:boolean;skipUnchanged?:boolean}) {
    expect(options?.sectorPipeline).toBe(true);
    expect(options?.skipUnchanged).toBe(true);
    this.flashSignal=signal;this.images.push({data:Buffer.from(data),address});
    if(this.flashError)throw this.flashError;
    return {verified:true,verification:'probe_full_compare',host_verified:false,probe_verified:true};
  }
  async *stream({signal}:{signal:AbortSignal}) {
    this.streamOpens++;
    yield {sample:{subscriptionId:3,kind:3,captureId:0,revision:1,sequence:0,timestampUs:0n,durationUs:0,validBitmap:0,flags:0,channel:0,byteSequence:0n,data:Buffer.from('old')}};
    yield {sample:{subscriptionId:3,kind:3,captureId:1,revision:1,sequence:0,timestampUs:1n,durationUs:0,validBitmap:0,flags:0,channel:0,byteSequence:0n,data:Buffer.from('abc')}};
    if(!signal.aborted)await new Promise<void>(resolve=>signal.addEventListener('abort',()=>resolve(),{once:true}));
  }
}
describe('RMLink public-service owner',()=>{
  it.each(['eof','error'] as const)('reopens a finished %s capture stream on a new subscription while keeping the control owner',async(ending)=>{
    const model=new ClientModel(),owner=new RMLinkTargetChannel(model as unknown as RMLinkClient);
    let endFirst!:()=>void;
    const firstEnding=new Promise<void>(resolve=>endFirst=resolve);
    let nextCapture=0;
    model.subscribe=async(kind?:string)=>({subscription_id:kind==='memory_series'?1:3,capture_id:++nextCapture});
    model.stream=async function*({signal}:{signal:AbortSignal}) {
      this.streamOpens++;
      if(this.streamOpens===1) {
        await firstEnding;
        if(ending==='error')throw new Error('capture data socket lost');
        return;
      }
      yield {sample:{subscriptionId:1,kind:1,captureId:2,revision:1,sequence:0,timestampUs:1n,
        durationUs:0,validBitmap:1,flags:0,values:[123]}} as any;
      await new Promise<void>(resolve=>{
        if(signal.aborted)resolve();else signal.addEventListener('abort',()=>resolve(),{once:true});
      });
    };
    const received:any[]=[];owner.onCapture(sample=>received.push(sample));
    try {
      await owner.connect({device:'STM32F103C8',speedKHz:4000,rmlinkDeviceId:'50787d15a924'});
      await owner.startRtt(0x20000400);await new Promise(resolve=>setImmediate(resolve));
      endFirst();await new Promise(resolve=>setImmediate(resolve));
      // Data transport termination is independent of target-control ownership.
      expect((await owner.getState()).ok).toBe(true);
      expect(owner.usingNative).toBe(true);
      await owner.subscribe('memory_series',{addresses:[0x20000100]});
      await new Promise(resolve=>setImmediate(resolve));
      expect(model.streamOpens).toBe(2);
      expect(received).toMatchObject([{subscriptionId:1,captureId:2,values:[123]}]);
      expect(model.opened).toBe(1);expect(model.closed).toBe(0);
    }finally{endFirst();await owner.dispose();}
  });
  it('runs to an entry address through the same public service owner',async()=>{
    const model=new ClientModel(),owner=new RMLinkTargetChannel(model as unknown as RMLinkClient);
    await owner.connect({device:'STM32F103C8',speedKHz:4000,rmlinkDeviceId:'50787d15a924'});
    let received:any;
    model.target=async(command:string,parameters?:any)=>{received={command,parameters};return {state:'Halted',pc:0x08001000,cleanupOk:true} as any;};
    expect(await owner.runToAddress(0x08001001,true)).toMatchObject({ok:true,targetState:'Halted',data:{pc:0x08001000,cleanupOk:true}});
    expect(received).toEqual({command:'run_to_address',parameters:{address:0x08001001,reset:true}});
    expect(model.opened).toBe(1);await owner.dispose();
  });
  it('routes probe=rmlink to one service owner without requiring USB selectors or a device ID',async()=>{
    const model=new ClientModel(),owner=new RMLinkTargetChannel(model as unknown as RMLinkClient);
    const forbidden=()=>{throw new Error('competing probe');};
    const selector=new SessionTargetSelector(forbidden,forbidden,()=>owner);
    expect(await selector.connect({probe:'rmlink',device:'STM32F103C8',interface:'SWD',speedKHz:4000}))
      .toMatchObject({ok:true,data:{diagnostics:{transport:'rmlink-service',deviceId:'50787d15a924'}}});
    expect(model.opened).toBe(1);expect(model.calls).toEqual(['connect']);
    await selector.dispose();expect(model.closed).toBe(1);
  });
  it('never guesses between multiple paired devices or falls back after a busy target',async()=>{
    const model=new ClientModel(),owner=new RMLinkTargetChannel(model as unknown as RMLinkClient);
    model.devices.push({device_id:'50787d15a925',paired:true,connected:true});
    expect((await owner.connect({probe:'rmlink',device:'STM32F103C8',speedKHz:4000})).errorCode).toBe('AmbiguousDevice');
    expect(model.opened).toBe(0);
    model.devices=[];
    expect((await owner.connect({probe:'rmlink',device:'STM32F103C8',speedKHz:4000})).errorCode).toBe('DeviceNotFound');
    model.target=async()=>{throw Object.assign(new Error('busy'),{errorCode:'TargetBusy',httpStatus:409});};
    const forbidden=()=>{throw new Error('competing probe');};
    const selector=new SessionTargetSelector(forbidden,forbidden,()=>owner);
    expect(await selector.connect({probe:'rmlink',rmlinkDeviceId:'50787d15a924',device:'STM32F103C8',speedKHz:4000}))
      .toMatchObject({ok:false,errorCode:'TargetBusy',message:expect.stringContaining('未执行烧录')});
    expect(selector.ownerKind).toBe('none');expect(model.opened).toBe(1);
  });
  it('preserves observed Cortex-M control state through the service owner contract',async()=>{
    const model=new ClientModel(),owner=new RMLinkTargetChannel(model as unknown as RMLinkClient);
    await owner.connect({device:'STM32F103C8',speedKHz:4000,rmlinkDeviceId:'50787d15a924'});
    expect((await owner.halt()).targetState).toBe('Halted');
    expect((await owner.step()).targetState).toBe('Halted');
    expect((await owner.run()).targetState).toBe('Running');
    expect((await owner.getState()).targetState).toBe('Running');
    await owner.dispose();
  });
  it('selects exactly one service owner and never constructs a competing probe',async()=>{
    const model=new ClientModel(),owner=new RMLinkTargetChannel(model as unknown as RMLinkClient);
    const forbidden=()=>{throw new Error('competing probe');};
    const selector=new SessionTargetSelector(forbidden,forbidden,()=>owner);
    expect((await selector.connect({device:'STM32F103C8',speedKHz:4000,rmlinkDeviceId:'50787d15a924'})).ok).toBe(true);
    expect((await selector.readMemory(0x20000000,4)).data?.bytes).toEqual(Buffer.from('78563412','hex'));
    expect(model.opened).toBe(1);await selector.dispose();expect(model.closed).toBe(1);
  });
  it('waits for H723 firmware to publish the RTT header before creating the probe subscription',async()=>{
    const model=new ClientModel(),owner=new RMLinkTargetChannel(model as unknown as RMLinkClient);
    model.rttAddress=0x20005800;
    model.rttReady=false;
    const subscribe=vi.spyOn(model,'subscribe');
    try {
      await owner.connect({device:'STM32H723VGT6',speedKHz:20000,rmlinkDeviceId:'50787d15a924'});
      for(let attempt=0;attempt<2;attempt++) {
        expect(await owner.startRtt(model.rttAddress)).toMatchObject({ok:false,errorCode:'RttInvalidControlBlock'});
      }
      expect(subscribe).not.toHaveBeenCalled();
      expect(model.streamOpens).toBe(0);
      model.rttReady=true;
      expect(await owner.startRtt(model.rttAddress)).toMatchObject({ok:true});
      await new Promise(resolve=>setImmediate(resolve));
      expect(subscribe).toHaveBeenCalledTimes(1);
      expect(subscribe).toHaveBeenCalledWith('rtt_stream',{control_block_address:model.rttAddress});
      expect((await owner.readRtt(0,256)).data?.bytes.toString()).toBe('abc');
      expect(model.calls).toEqual(['connect','read_memory','read_memory','read_memory']);
      expect(model.opened).toBe(1);
    } finally {await owner.dispose();}
  });
  it('joins a running Timeline stream after RTT initialization and leaves it open on RTT stop',async()=>{
    const model=new ClientModel(),owner=new RMLinkTargetChannel(model as unknown as RMLinkClient);
    model.rttReady=false;
    let publish!:()=>void;
    const ready=new Promise<void>(resolve=>publish=resolve);
    const stream=model.stream.bind(model);
    model.stream=async function*(options) {
      await ready;
      yield* stream(options);
    };
    model.subscribe=async(kind?:string)=>({subscription_id:kind==='memory_series'?1:3,capture_id:1});
    const unsubscribe=vi.spyOn(model,'unsubscribe');
    try {
      await owner.connect({device:'STM32F103C8',speedKHz:4000});
      await owner.subscribe('memory_series',{addresses:[0x20000100]});
      expect(await owner.startRtt(model.rttAddress)).toMatchObject({ok:false,errorCode:'RttInvalidControlBlock'});
      model.rttReady=true;
      expect((await owner.startRtt(model.rttAddress)).ok).toBe(true);
      publish();
      await new Promise(resolve=>setImmediate(resolve));
      expect((await owner.readRtt(0,256)).data?.bytes.toString()).toBe('abc');
      expect((await owner.stopRtt()).ok).toBe(true);
      expect(unsubscribe.mock.calls).toEqual([[3]]);
      expect(model.streamOpens).toBe(1);
    } finally {publish();await owner.dispose();}
  });
  it('RTT reads consume the subscription cache without target polling after the header check',async()=>{
    const model=new ClientModel(),owner=new RMLinkTargetChannel(model as unknown as RMLinkClient);
    await owner.connect({device:'STM32F103C8',speedKHz:4000,rmlinkDeviceId:'50787d15a924'});
    expect((await owner.startRtt(0x20000400)).ok).toBe(true);
    await new Promise(resolve=>setImmediate(resolve));
    expect((await owner.readRtt(0,2)).data?.bytes.toString()).toBe('ab');
    expect((await owner.readRtt(0,2)).data?.bytes.toString()).toBe('c');
    expect(model.calls).toEqual(['connect','read_memory']);await owner.dispose();
  });
  it('owner loss terminates access and instruction stepping returns halted state',async()=>{
    const model=new ClientModel(),owner=new RMLinkTargetChannel(model as unknown as RMLinkClient);
    await owner.connect({device:'STM32F103C8',speedKHz:4000,rmlinkDeviceId:'50787d15a924'});
    expect((await owner.stepOut({functionStart:0,functionEnd:0})).errorCode).toBe('StepOutFunctionRangeInvalid');
    const instr=await owner.stepIntoInstruction();
    expect(instr).toMatchObject({ok:true,targetState:'Halted',data:{classification:'instruction',instructions:1,cleanupOk:true}});
    model.failed=true;expect((await owner.halt()).errorCode).toBe('NativeOwnerLost');
    expect(owner.usingNative).toBe(false);await owner.dispose();
  });
  it('a rejected command keeps the existing owner available for the next valid command',async()=>{
    const model=new ClientModel(),owner=new RMLinkTargetChannel(model as unknown as RMLinkClient);
    await owner.connect({device:'STM32F103C8',speedKHz:0,rmlinkDeviceId:'50787d15a924'});
    model.rejectOnce=true;expect((await owner.readRegister(19)).errorCode).toBe('InvalidRequest');
    expect(owner.usingNative).toBe(true);expect((await owner.halt()).ok).toBe(true);
    await owner.dispose();
  });
  it('ELF Flash uses physical load addresses and page padding through the same public client',async()=>{
    const directory=await mkdtemp(join(tmpdir(),'rmlink-elf-'));
    const elf=Buffer.alloc(0x104);elf.set([0x7f,0x45,0x4c,0x46,1,1,1]);
    elf.writeUInt16LE(2,16);elf.writeUInt16LE(40,18);elf.writeUInt32LE(1,20);
    elf.writeUInt32LE(0x34,28);elf.writeUInt16LE(32,42);elf.writeUInt16LE(1,44);
    // .data VMA in RAM, LMA in Flash. The ELF parser must select the latter.
    for(const [offset,value] of [[0,1],[4,0x100],[8,0x20000000],[12,0x08000104],[16,4],[20,4],[24,6],[28,4]])elf.writeUInt32LE(value,0x34+offset);
    elf.set([1,2,3,4],0x100);const path=join(directory,'fixture.elf');await writeFile(path,elf);
    const model=new ClientModel(),owner=new RMLinkTargetChannel(model as unknown as RMLinkClient);
    try {
      await owner.connect({device:'STM32F103C8',speedKHz:0,rmlinkDeviceId:'50787d15a924'});
      await owner.startRtt(0x20000400);await new Promise(resolve=>setImmediate(resolve));
      expect(model.streamOpens).toBe(1);
      const result=await owner.flash(path,'STM32F103C8');
      expect(result.ok).toBe(true);
      expect(result.data?.diagnostics?.verification).toBe('probe_full_compare');
      expect(owner.usingNative).toBe(true);
      await owner.startRtt(0x20000400);await new Promise(resolve=>setImmediate(resolve));
      expect(model.streamOpens).toBe(2);
      expect((await owner.readRtt(0,10)).data?.bytes.toString()).toBe('abc');
      expect(model.opened).toBe(1);expect(model.images).toHaveLength(1);
      expect(model.images[0].address).toBe(0x08000000);expect(model.images[0].data.length).toBe(1024);
      expect([...model.images[0].data.subarray(0x104,0x108)]).toEqual([1,2,3,4]);expect(model.images[0].data[0]).toBe(255);
      const abort=new AbortController();abort.abort();
      expect((await owner.flash(path,'STM32F103C8',{signal:abort.signal})).errorCode).toBe('RequestCancelled');
      expect((await owner.flash(path,'STM32F407VE')).errorCode).toBe('TargetMismatch');
      expect(model.images).toHaveLength(1);
      model.flashError=Object.assign(new Error('Board cancelled and halted'),{errorCode:'FlashCancelled',httpStatus:409});
      const cancellation=new AbortController();
      expect((await owner.flash(path,'STM32F103C8',{signal:cancellation.signal})).errorCode).toBe('RequestCancelled');
      expect(model.flashSignal).toBe(cancellation.signal);
      expect(owner.usingNative).toBe(true);
    }finally{await owner.dispose();await rm(directory,{recursive:true,force:true});}
  });
  it('persists service Flash failure progress before owner disposal without replaying the image',async()=>{
    const directory=await mkdtemp(join(tmpdir(),'rmlink-flash-failure-'));
    const elf=Buffer.alloc(0x104);elf.set([0x7f,0x45,0x4c,0x46,1,1,1]);
    elf.writeUInt16LE(2,16);elf.writeUInt16LE(40,18);elf.writeUInt32LE(1,20);
    elf.writeUInt32LE(0x34,28);elf.writeUInt16LE(32,42);elf.writeUInt16LE(1,44);
    for(const [offset,value] of [[0,1],[4,0x100],[8,0x08000000],[12,0x08000000],[16,4],[20,4],[24,5],[28,4]])elf.writeUInt32LE(value,0x34+offset);
    const path=join(directory,'fixture.elf');await writeFile(path,elf);
    const progress={phase:'failed',probe_error:10,probe_error_address:0xe000edf0,
      programmed_bytes:0,erased_pages:0,probe_elapsed_us:5000000,probe_stage_us:{loader:5000000}};
    const model=new ClientModel(),owner=new RMLinkTargetChannel(model as unknown as RMLinkClient);
    model.flashError=Object.assign(new Error('Probe Flash ended in failed, error=10'),{
      errorCode:'FlashFailed',httpStatus:500,details:{progress},
    });
    const record=vi.spyOn(log,'dll').mockImplementation(()=>{});
    try {
      await owner.connect({device:'STM32F103C8',speedKHz:4000,rmlinkDeviceId:'50787d15a924'});
      const result=await owner.flash(path,'STM32F103C8');
      expect(result).toMatchObject({ok:false,errorCode:'FlashFailed',diagnostics:{elfPath:path,device:'STM32F103C8',httpStatus:500,progress}});
      expect(record).toHaveBeenCalledWith(expect.stringContaining('"probe_error":10'),{persist:true});
      expect(record).toHaveBeenCalledWith(expect.stringContaining('"probe_error_address":3758157296'),{persist:true});
      expect(model.images).toHaveLength(1);expect(model.opened).toBe(1);expect(model.closed).toBe(0);
      expect(owner.usingNative).toBe(true);
      await owner.dispose();expect(model.closed).toBe(1);
      expect(result.diagnostics?.progress).toEqual(progress);
    }finally{record.mockRestore();await owner.dispose();await rm(directory,{recursive:true,force:true});}
  });
  it('honors read priorities and cancellation without losing the owner',async()=>{
    const model=new ClientModel(),owner=new RMLinkTargetChannel(model as unknown as RMLinkClient);
    await owner.connect({device:'STM32H723VGT6',speedKHz:4000,rmlinkDeviceId:'50787d15a924'});
    let release!:()=>void;
    const calls:string[]=[];
    model.target=async(command:string)=>{
      calls.push(command);
      if(calls.length===1)await new Promise<void>(resolve=>{release=resolve;});
      return command==='read_memory'?{data:'78563412'}:{} as any;
    };
    const first=owner.readMemory(0x24000000,4,{priority:'background'});
    const cancelled=new AbortController();
    const queued=owner.readMemory(0x24000004,4,{priority:'background',signal:cancelled.signal});
    const watch=owner.readMemory(0x24000008,4,{priority:'watch'});
    const halt=owner.halt();cancelled.abort();release();
    expect((await queued).errorCode).toBe('TargetReadCancelled');
    await Promise.all([first,watch,halt]);
    expect(calls).toEqual(['read_memory','halt','read_memory']);
    expect(owner.usingNative).toBe(true);await owner.dispose();
  });
});

function createThumbTargetOracle(options: {
  pc: number;
  lr?: number;
  sp?: number;
  msp?: number;
  psp?: number;
  fpbSlots?: number;
  memory: Map<number, number>;
  stepMap?: Map<number, number>;
  runBehavior?: (activeBreakpoints: Map<number, number>) => {
    immediateHalt?: boolean;
    pollsBeforeHalt?: number;
    stopPc?: number;
    neverHalt?: boolean;
    recoveryPc?: number;
  };
}) {
  let pc = options.pc >>> 0;
  const regs = new Map<number, number>([
    [13, (options.sp ?? 0x20001000) >>> 0],
    [14, (options.lr ?? 0x08000201) >>> 0],
    [15, pc],
    [17, (options.msp ?? 0x20001000) >>> 0],
    [18, (options.psp ?? 0x20002000) >>> 0],
  ]);
  const fpbSlots = options.fpbSlots ?? 6;
  const activeBps = new Map<number, number>();
  const calls: Array<{ command: string; params: Record<string, unknown> }> = [];
  let halted = true;
  let pendingPolls = 0;
  let plannedStopPc: number | undefined;
  let recoveryPc: number | undefined;
  let neverHalt = false;

  const readByte = (addr: number): number => {
    const wordAddr = (addr & ~3) >>> 0;
    const word = options.memory.get(wordAddr) ?? 0;
    return (word >>> ((addr & 3) * 8)) & 0xff;
  };

  const client = {
    async init() { return { devices: [{ device_id: '50787d15a924', paired: true, connected: true }] }; },
    async open() {},
    async close() {},
    async target(command: string, params: Record<string, unknown> = {}) {
      calls.push({ command, params });
      if (command === 'connect') return { connected: true };
      if (command === 'read_register') {
        const index = Number(params.index);
        if (!halted) throw Object.assign(new Error('Core must be halted'), { httpStatus: 400, errorCode: 'InvalidRequest' });
        return { index, value: index === 15 ? pc : (regs.get(index) ?? 0) };
      }
      if (command === 'read_memory') {
        const address = Number(params.address);
        const len = Number(params.byte_length);
        const buf = Buffer.alloc(len);
        for (let i = 0; i < len; i++) buf[i] = readByte((address + i) >>> 0);
        return { address, data: buf.toString('hex') };
      }
      if (command === 'set_breakpoint') {
        const address = Number(params.address);
        if (!Number.isInteger(address) || (address & 1) !== 0) {
          throw Object.assign(new Error('FPB requires an even address'), { httpStatus: 400, errorCode: 'InvalidRequest' });
        }
        let slot = -1;
        for (let i = 0; i < fpbSlots; i++) {
          if (!activeBps.has(i)) { slot = i; break; }
        }
        if (slot < 0) {
          throw Object.assign(new Error('No free FPB comparator'), { httpStatus: 400, errorCode: 'InvalidRequest' });
        }
        activeBps.set(slot, address >>> 0);
        return { id: slot, address: address >>> 0, kind: 'hardware' };
      }
      if (command === 'clear_breakpoint') {
        const id = Number(params.id);
        if (!activeBps.has(id)) {
          throw Object.assign(new Error('Unknown breakpoint'), { httpStatus: 400, errorCode: 'InvalidRequest' });
        }
        activeBps.delete(id);
        return { cleared: id };
      }
      if (command === 'step') {
        // Real Cortex-M FPB keeps halting on an enabled comparator at PC.
        const blockedByBp = [...activeBps.values()].includes((pc & ~1) >>> 0);
        if (!blockedByBp) {
          pc = (options.stepMap?.get(pc) ?? (pc + 2)) >>> 0;
          regs.set(15, pc);
        }
        halted = true;
        return { command: 'step', dhcsr: 0x30003, state: 'Halted' };
      }
      if (command === 'run') {
        const behavior = options.runBehavior?.(new Map(activeBps)) ?? {};
        neverHalt = Boolean(behavior.neverHalt);
        recoveryPc = behavior.recoveryPc;
        plannedStopPc = behavior.stopPc;
        if (behavior.immediateHalt) {
          if (plannedStopPc !== undefined) { pc = plannedStopPc >>> 0; regs.set(15, pc); }
          halted = true;
          return { command: 'run', dhcsr: 0x30003, state: 'Halted' };
        }
        halted = false;
        pendingPolls = behavior.pollsBeforeHalt ?? 1;
        return { command: 'run', dhcsr: 0x10001, state: 'Running' };
      }
      if (command === 'state') {
        if (!halted && !neverHalt) {
          if (pendingPolls > 0) pendingPolls--;
          if (pendingPolls === 0) {
            halted = true;
            if (plannedStopPc !== undefined) { pc = plannedStopPc >>> 0; regs.set(15, pc); }
          }
        }
        return { dhcsr: halted ? 0x30003 : 0x10001, state: halted ? 'Halted' : 'Running' };
      }
      if (command === 'halt') {
        halted = true;
        if (recoveryPc !== undefined) { pc = recoveryPc >>> 0; regs.set(15, pc); }
        return { command: 'halt', dhcsr: 0x30003, state: 'Halted' };
      }
      return {};
    },
  };

  return {
    client: client as unknown as RMLinkClient,
    calls,
    activeBps,
    getPc: () => pc,
    setPc: (next: number) => { pc = next >>> 0; regs.set(15, pc); },
  };
}

describe('RMLink source stepping (stepOver, stepInto, stepOut)', () => {
  it('stepOverSourceLine steps non-call instructions then sets a temporary breakpoint over BL and BLX Rm', async () => {
    // 0x08000100: MOVS R0, #1 (0x2001, 16-bit)
    // 0x08000102: BL callee   (hw1=0xF000, hw2=0xF810 -> 32-bit, return addr = 0x08000106)
    // 0x08000106: BLX R3      (0x4798, 16-bit, return addr = 0x08000108)
    // 0x08000108: next line
    const memory = new Map<number, number>([
      [0x08000100, (0xF000 << 16) | 0x2001],
      [0x08000104, (0x4798 << 16) | 0xF810],
      [0x08000108, 0x46C046C0],
    ]);
    let runCount = 0;
    const oracle = createThumbTargetOracle({
      pc: 0x08000100,
      memory,
      stepMap: new Map([[0x08000100, 0x08000102]]),
      runBehavior: (bps) => {
        runCount++;
        const target = [...bps.values()][0];
        if (runCount === 1) {
          expect(target).toBe(0x08000106);
          return { pollsBeforeHalt: 2, stopPc: 0x08000106 };
        }
        expect(target).toBe(0x08000108);
        // Simulate RMLink target.py returning Halted immediately when hit fast.
        return { immediateHalt: true, stopPc: 0x08000108 };
      },
    });
    const owner = new RMLinkTargetChannel(oracle.client);
    await owner.connect({ device: 'STM32F407VE', speedKHz: 4000, rmlinkDeviceId: '50787d15a924' });
    const resumed = vi.fn();

    const result = await owner.stepOverSourceLine({
      lineStart: 0x08000100,
      lineEnd: 0x08000108,
      timeoutMs: 2000,
      maxInstructionSteps: 16,
    }, resumed);

    expect(result).toMatchObject({
      ok: true,
      targetState: 'Halted',
      data: {
        pcBefore: 0x08000100,
        pcAfter: 0x08000108,
        classification: 'callReturnBreakpoint',
        instructions: 3,
        temporaryBreakpointCount: 2,
        cleanupOk: true,
        stopReason: 'TemporaryBreakpoint',
      },
    });
    expect(resumed).toHaveBeenCalledTimes(1);
    expect(oracle.activeBps.size).toBe(0);
    await owner.dispose();
  });

  it('stepOverSourceLine preserves user breakpoints at PC and keeps logical IDs stable across physical slot remapping', async () => {
    // 0x08000100: BL callee (hw1=0xF000, hw2=0xF810), return addr = 0x08000104
    const memory = new Map<number, number>([
      [0x08000100, (0xF810 << 16) | 0xF000],
      [0x08000104, 0x46C046C0],
    ]);
    const oracle = createThumbTargetOracle({
      pc: 0x08000100,
      memory,
      runBehavior: (bps) => {
        // User BP at 0x08000100 must be disabled while running; temp BP at 0x08000104 must be installed.
        expect([...bps.values()]).not.toContain(0x08000100);
        expect([...bps.values()]).toContain(0x08000104);
        return { immediateHalt: true, stopPc: 0x08000104 };
      },
    });
    const owner = new RMLinkTargetChannel(oracle.client);
    await owner.connect({ device: 'STM32F407VE', speedKHz: 4000, rmlinkDeviceId: '50787d15a924' });

    // Occupy slot 0, then slot 1 at PC=0x08000100, then free slot 0 so user BP is on logical/physical slot 1.
    const bp0 = await owner.setBreakpoint(0x08000300);
    const bpAtPc = await owner.setBreakpoint(0x08000100);
    expect(bp0.data?.id).toBe(0);
    expect(bpAtPc.data?.id).toBe(1);
    await owner.clearBreakpoint(0);
    expect(oracle.activeBps.get(1)).toBe(0x08000100);

    const step = await owner.stepOverSourceLine({
      lineStart: 0x08000100,
      lineEnd: 0x08000104,
      timeoutMs: 2000,
    });
    expect(step).toMatchObject({
      ok: true,
      targetState: 'Halted',
      data: { pcBefore: 0x08000100, pcAfter: 0x08000104, cleanupOk: true, temporaryBreakpointCount: 1 },
    });
    // Restored user BP was re-allocated into slot 0 (lowest free slot in target.py),
    // while logical ID 1 must still clear it cleanly.
    expect([...oracle.activeBps.values()]).toEqual([0x08000100]);
    expect((await owner.clearBreakpoint(1)).ok).toBe(true);
    expect(oracle.activeBps.size).toBe(0);
    await owner.dispose();
  });

  it('stepOverSourceLine shares an existing user breakpoint at the return address without clearing it', async () => {
    const memory = new Map<number, number>([
      [0x08000100, (0xF810 << 16) | 0xF000],
      [0x08000104, 0x46C046C0],
    ]);
    const oracle = createThumbTargetOracle({
      pc: 0x08000100,
      memory,
      runBehavior: () => ({ immediateHalt: true, stopPc: 0x08000104 }),
    });
    const owner = new RMLinkTargetChannel(oracle.client);
    await owner.connect({ device: 'STM32F407VE', speedKHz: 4000, rmlinkDeviceId: '50787d15a924' });
    const existing = await owner.setBreakpoint(0x08000104);
    expect(existing.ok).toBe(true);

    const step = await owner.stepOverSourceLine({ lineStart: 0x08000100, lineEnd: 0x08000104 });
    expect(step).toMatchObject({
      ok: true,
      targetState: 'Halted',
      data: { pcAfter: 0x08000104, temporaryBreakpointCount: 0, cleanupOk: true, stopReason: 'TemporaryBreakpoint' },
    });
    expect([...oracle.activeBps.values()]).toEqual([0x08000104]);
    await owner.dispose();
  });

  it('stepOverSourceLine stops at a callee user breakpoint and cleans up its temporary breakpoint', async () => {
    const memory = new Map<number, number>([
      [0x08000100, (0xF810 << 16) | 0xF000],
      [0x08000104, 0x46C046C0],
    ]);
    const oracle = createThumbTargetOracle({
      pc: 0x08000100,
      memory,
      runBehavior: () => ({ pollsBeforeHalt: 1, stopPc: 0x08000500 }),
    });
    const owner = new RMLinkTargetChannel(oracle.client);
    await owner.connect({ device: 'STM32F407VE', speedKHz: 4000, rmlinkDeviceId: '50787d15a924' });
    await owner.setBreakpoint(0x08000500);

    const step = await owner.stepOverSourceLine({ lineStart: 0x08000100, lineEnd: 0x08000108 });
    expect(step).toMatchObject({
      ok: true,
      targetState: 'Halted',
      data: { pcBefore: 0x08000100, pcAfter: 0x08000500, stopReason: 'Breakpoint', cleanupOk: true },
    });
    expect([...oracle.activeBps.values()]).toEqual([0x08000500]);
    await owner.dispose();
  });

  it('stepOverSourceLine performs RecoveryHalt and cleans up breakpoints on StepTimeout', async () => {
    const memory = new Map<number, number>([
      [0x08000100, (0xF810 << 16) | 0xF000],
      [0x08000104, 0x46C046C0],
    ]);
    const oracle = createThumbTargetOracle({
      pc: 0x08000100,
      memory,
      runBehavior: () => ({ neverHalt: true, recoveryPc: 0x08000900 }),
    });
    const owner = new RMLinkTargetChannel(oracle.client);
    await owner.connect({ device: 'STM32F407VE', speedKHz: 4000, rmlinkDeviceId: '50787d15a924' });
    await owner.setBreakpoint(0x08000100);

    const step = await owner.stepOverSourceLine({ lineStart: 0x08000100, lineEnd: 0x08000104, timeoutMs: 20 });
    expect(step).toMatchObject({
      ok: false,
      errorCode: 'StepTimeout',
      targetState: 'Halted',
      data: {
        pcBefore: 0x08000100,
        pcAfter: 0x08000900,
        stopReason: 'RecoveryHalt',
        classification: 'recoveredHalt',
        cleanupOk: true,
      },
    });
    // Temporary breakpoint at 0x08000104 cleared, user breakpoint at 0x08000100 restored.
    expect([...oracle.activeBps.values()]).toEqual([0x08000100]);
    expect(owner.usingNative).toBe(true);
    await owner.dispose();
  });

  it('stepOverSourceLine maps FPB exhaustion to BreakpointResourceExhausted and keeps owner alive', async () => {
    const memory = new Map<number, number>([
      [0x08000100, (0xF810 << 16) | 0xF000],
    ]);
    const oracle = createThumbTargetOracle({ pc: 0x08000100, fpbSlots: 1, memory });
    const owner = new RMLinkTargetChannel(oracle.client);
    await owner.connect({ device: 'STM32F407VE', speedKHz: 4000, rmlinkDeviceId: '50787d15a924' });
    await owner.setBreakpoint(0x08000400);

    const step = await owner.stepOverSourceLine({ lineStart: 0x08000100, lineEnd: 0x08000104 });
    expect(step).toMatchObject({ ok: false, errorCode: 'BreakpointResourceExhausted' });
    expect(owner.usingNative).toBe(true);
    expect([...oracle.activeBps.values()]).toEqual([0x08000400]);
    await owner.dispose();
  });

  it('stepIntoSourceLine enters a call instruction while preserving user breakpoints at PC', async () => {
    // 0x08000100: MOVS R0, #1 (16-bit)
    // 0x08000102: BL callee   (32-bit, jumps to 0x08000500)
    const memory = new Map<number, number>([
      [0x08000100, (0xF000 << 16) | 0x2001],
      [0x08000104, 0x46C0F810],
    ]);
    const oracle = createThumbTargetOracle({
      pc: 0x08000100,
      memory,
      stepMap: new Map([
        [0x08000100, 0x08000102],
        [0x08000102, 0x08000500],
      ]),
    });
    const owner = new RMLinkTargetChannel(oracle.client);
    await owner.connect({ device: 'STM32F407VE', speedKHz: 4000, rmlinkDeviceId: '50787d15a924' });
    await owner.setBreakpoint(0x08000100);

    const step = await owner.stepIntoSourceLine({ lineStart: 0x08000100, lineEnd: 0x08000106 });
    expect(step).toMatchObject({
      ok: true,
      targetState: 'Halted',
      data: {
        pcBefore: 0x08000100,
        pcAfter: 0x08000500,
        classification: 'call',
        instructions: 2,
        cleanupOk: true,
        phase: 'sourceLine',
      },
    });
    expect([...oracle.activeBps.values()]).toEqual([0x08000100]);
    await owner.dispose();
  });

  it('stepOut runs to Thumb LR and supports Cortex-M EXC_RETURN stack unwinding', async () => {
    const memory = new Map<number, number>([
      [0x08000200, 0x46C046C0],
      [0x08000300, 0x46C046C0],
      // Stacked PC at PSP + 24 = 0x20002018 -> 0x08000301 (Thumb bit set)
      [0x20002018, 0x08000301],
    ]);
    const normalOracle = createThumbTargetOracle({
      pc: 0x08000510,
      lr: 0x08000201,
      memory,
      runBehavior: (bps) => {
        expect([...bps.values()]).toEqual([0x08000200]);
        return { immediateHalt: true, stopPc: 0x08000200 };
      },
    });
    const normalOwner = new RMLinkTargetChannel(normalOracle.client);
    await normalOwner.connect({ device: 'STM32F407VE', speedKHz: 4000, rmlinkDeviceId: '50787d15a924' });
    const normalOut = await normalOwner.stepOut({ functionStart: 0x08000500, functionEnd: 0x08000540 });
    expect(normalOut).toMatchObject({
      ok: true,
      targetState: 'Halted',
      data: {
        pcBefore: 0x08000510,
        pcAfter: 0x08000200,
        returnAddress: 0x08000200,
        classification: 'returnBreakpoint',
        cleanupOk: true,
      },
    });
    expect(normalOracle.activeBps.size).toBe(0);
    await normalOwner.dispose();

    const excOracle = createThumbTargetOracle({
      pc: 0x08000610,
      lr: 0xFFFFFFFD, // Thread mode, PSP, basic frame
      psp: 0x20002000,
      memory,
      runBehavior: (bps) => {
        expect([...bps.values()]).toEqual([0x08000300]);
        return { immediateHalt: true, stopPc: 0x08000300 };
      },
    });
    const excOwner = new RMLinkTargetChannel(excOracle.client);
    await excOwner.connect({ device: 'STM32F407VE', speedKHz: 4000, rmlinkDeviceId: '50787d15a924' });
    const excOut = await excOwner.stepOut({ functionStart: 0x08000600, functionEnd: 0x08000640 });
    expect(excOut).toMatchObject({
      ok: true,
      targetState: 'Halted',
      data: {
        pcBefore: 0x08000610,
        pcAfter: 0x08000300,
        returnAddress: 0x08000300,
        classification: 'exceptionReturnBreakpoint',
        cleanupOk: true,
      },
    });
    expect(excOracle.activeBps.size).toBe(0);
    await excOwner.dispose();
  });
});
