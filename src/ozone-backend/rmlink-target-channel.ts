/** Experimental RMLink owner. Uses the public SDK; target execution stays in Connector.
 * SDK source in clients/rmlink is vendored from @rmlink/client 0.2.8 (Apache-2.0).
 */
import { RMLinkClient, CaptureSample, SubscriptionConfig } from '../../clients/rmlink/rmlink-client.mjs';
import type { SessionTargetOwner, SessionTargetConnectConfig, TargetChannelInfo } from './session-target-channel';
import type {
  CppJLinkResult,
  NativeStepIntoDiagnostics,
  NativeStepIntoSourceLineRequest,
  NativeStepOutDiagnostics,
  NativeStepOutRequest,
  NativeStepOverDiagnostics,
  NativeStepOverRequest,
  NativeStepTimings,
} from './cpp-jlink-channel';
import { NativeScheduler, NativeSchedulerCancelledError, NativeScheduleOptions } from './native-scheduler';
import type { CppJLinkReadOptions } from './cpp-jlink-channel';
import { log } from '../utils/logger';
import {readFile} from 'node:fs/promises';
import {parseElf32LoadSegments,calculateEraseSectors,coalesceFlashProgramRanges,resolveFlashTarget,CmsisDapFlashOptions,CmsisDapFlashResult,FlashTargetDefinition} from './cmsis-dap-flasher';
import { CmsisDapRttEnumOptions, CmsisDapRttEnumResult, CmsisDapRttMemoryRange, CmsisDapRttStartOptions, CmsisDapRttWriteOptions, CmsisDapRttWriteResult, CmsisDapRunToAddressResult } from './cmsis-dap-helper-channel';
import { isValidRttEnumResult, isValidRttWriteResult, RttCapabilities, rttCapability, unavailableRttCapabilities, validateRttMemoryRanges } from './rtt-contract';
import { createRMLinkFlashProgressReporter } from './rmlink-flash-progress';
import { SeggerRttMemoryEngine } from './segger-rtt-memory';

export class RMLinkTargetChannel implements SessionTargetOwner {
  readonly kind = 'cmsis-dap' as const;
  readonly supportsSubscriptions = true;
  flashTarget:FlashTargetDefinition|null=null;
  private readonly client: RMLinkClient;
  private readonly scheduler = new NativeScheduler();
  private connected = false;
  private readonly breakpoints = new Map<number, { physicalId: number; address: number }>();
  private streamAbort: AbortController | null = null;
  private streamTask: Promise<void> | null = null;
  private readonly listeners = new Set<(sample: CaptureSample) => void>();
  private readonly streamLostListeners = new Set<()=>void>();
  private readonly rttData = new Map<number, Buffer>();
  private readonly rttIds = new Set<number>();
  private readonly activeCaptures=new Map<number,number>();
  private rttCacheDropped=0;
  private rttControlBlockAddress:number|undefined;
  private rttCustomRamRanges:readonly CmsisDapRttMemoryRange[]|undefined;
  private rttMemoryOnly=false;
  private readonly rttMemoryEngine: SeggerRttMemoryEngine;
  private rttWriteChain: Promise<unknown> = Promise.resolve();
  private flashing=false;
  constructor(client = new RMLinkClient()) {
    this.client = client;
    this.rttMemoryEngine = new SeggerRttMemoryEngine({
      read: (address, size, priority, signal) => this.readMemoryWithPriority(address, size, priority, signal),
      write: (address, bytes, priority) => this.writeMemoryWithPriority(address, bytes, priority),
    }, { maxChunkBytes: 128, writeAlignmentBytes: 4 });
  }
  get usingNative() { return this.connected; }
  async connect(config: SessionTargetConnectConfig): Promise<CppJLinkResult<TargetChannelInfo>> {
    if (config.interface && config.interface!=='SWD') return this.failure('RMLink currently requires interface: SWD','InvalidConfiguration');
    try {
      const status=await this.client.init() as {devices?:Array<{device_id:string;paired:boolean;connected:boolean}>};
      let deviceId=config.rmlinkDeviceId;
      if(!deviceId){
        const candidates=(status?.devices || []).filter(d=>d.paired && d.connected);
        if(candidates.length!==1)return this.failure(
          candidates.length?'Multiple RMLink devices are online; set rmlinkDeviceId.':'No paired RMLink device is online. Start the RMLink connection service and check the hotspot.',
          candidates.length?'AmbiguousDevice':'DeviceNotFound');
        deviceId=candidates[0].device_id;
      }
      const target=resolveFlashTarget(config.device);
      await this.client.open(deviceId);
      await this.client.target('connect',{clock_hz: config.speedKHz ? config.speedKHz*1000 : 4000000,device:target.name});
      this.connected = true;
      this.flashTarget=target;
      return this.success({channel:'cmsis-dap',diagnostics:{transport:'rmlink-service',deviceId,subscriptions:true}});
    } catch (error) {
      await this.client.close().catch(()=>{});
      const code=(error as {errorCode?:string;code?:string}).errorCode || (error as {code?:string}).code;
      return this.failure(code==='TargetBusy'
        ? 'RMLink 目标正被另一个调试会话占用，请结束那个会话后重试。当前未执行烧录。'
        : String(error),code || 'RMLinkConnectFailed');
    }
  }
  private success<T>(data:T,targetState?:CppJLinkResult<T>['targetState'],elapsedMs=0):CppJLinkResult<T> {
    return {ok:true,message:'RMLink',targetState:targetState ?? (this.connected?'Unknown':'Disconnected'),elapsedMs,data};
  }
  private failure<T>(message:string,errorCode='UnsupportedCapability',targetState:CppJLinkResult<T>['targetState']='Error',elapsedMs=0,data?:T):CppJLinkResult<T> {
    return {ok:false,message,errorCode,targetState,elapsedMs,...(data===undefined?{}:{data})};
  }
  private async rawTarget<T>(command:string,params:Record<string,unknown>={},signal?:AbortSignal):Promise<CppJLinkResult<T>> {
    if(!this.connected) return this.failure('RMLink owner unavailable','NativeOwnerLost');
    if(signal?.aborted) return this.failure('RMLink read cancelled','TargetReadCancelled');
    const started=performance.now();
    try {
      const data=await this.client.target<T>(command,params);
      if(signal?.aborted) return this.failure('RMLink read cancelled','TargetReadCancelled');
      const state=data && typeof data==='object' ? (data as {state?:unknown;dhcsr?:unknown}) : {};
      const elapsedMs=Math.round(performance.now()-started);
      const result=this.success(data,undefined,elapsedMs);
      if(state.state==='Halted' || state.state==='Running')result.targetState=state.state;
      else if(typeof state.dhcsr==='number')result.targetState=state.dhcsr&0x20000?'Halted':'Running';
      return result;
    } catch(error) {
      const response=error as {httpStatus?:number;errorCode?:string};
      const elapsedMs=Math.round(performance.now()-started);
      log.dll(`[cmsis-dap] [rmlink] request failed command=${command} status=${response.httpStatus ?? 'transport'} code=${response.errorCode ?? 'unknown'} elapsedMs=${elapsedMs} error=${String(error)}`);
      if(response.httpStatus && response.httpStatus<500)return this.failure(String(error),response.errorCode || 'RMLinkRequestFailed','Error',elapsedMs);
      this.connected=false;return this.failure(String(error),'NativeOwnerLost','Disconnected',elapsedMs);
    }
  }
  private async control<T>(command:string,params:Record<string,unknown>={},options:NativeScheduleOptions={priority:'control'}):Promise<CppJLinkResult<T>> {
    if(!this.connected) return this.failure('RMLink owner unavailable','NativeOwnerLost');
    try { return await this.scheduler.schedule(()=>this.rawTarget<T>(command,params,options.signal),options); }
    catch(error) {
      if(error instanceof NativeSchedulerCancelledError)return this.failure(String(error),'TargetReadCancelled');
      this.connected=false;return this.failure(String(error),'NativeOwnerLost','Disconnected');
    }
  }
  private async runControlSection<T>(execute:()=>Promise<CppJLinkResult<T>>):Promise<CppJLinkResult<T>> {
    if(!this.connected) return this.failure('RMLink owner unavailable','NativeOwnerLost');
    if(this.flashing) return this.failure('Flash operation owns the target','RequestBusy');
    try {
      return await this.scheduler.withPaused(['timeline','background'],()=>this.scheduler.schedule(async()=>{
        if(!this.connected) return this.failure<T>('RMLink owner unavailable','NativeOwnerLost');
        if(this.flashing) return this.failure<T>('Flash operation owns the target','RequestBusy');
        return execute();
      },{priority:'control'}));
    } catch(error) {
      if(error instanceof NativeSchedulerCancelledError)return this.failure(String(error),'TargetReadCancelled');
      this.connected=false;return this.failure(String(error),'NativeOwnerLost','Disconnected');
    }
  }
  halt() { return this.control('halt'); }
  run() { return this.control('run'); }
  async step():Promise<CppJLinkResult<any>> {
    if(this.breakpoints.size===0) return this.control('step');
    return this.runControlSection(async()=>{
      const pcRes=await this.rawTarget<{value:number}>('read_register',{index:15});
      if(!pcRes.ok || !pcRes.data) return pcRes;
      const stepped=await this.stepPreservingUsersRaw(pcRes.data.value >>> 0);
      return stepped.result;
    });
  }
  reset() { return this.control('reset'); }
  runToAddress(address:number,reset:boolean) { return this.control<CmsisDapRunToAddressResult>('run_to_address',{address,reset}); }
  getState() { return this.control<{state:string}>('state'); }
  readRegister(index:number) { return this.control<{value:number}>('read_register',{index}); }
  async readMemory(address:number,size:number,options:CppJLinkReadOptions={}):Promise<CppJLinkResult<{bytes:Uint8Array}>> {
    return this.readMemoryWithPriority(address, size, options.priority || 'watch', options.signal);
  }
  private async readMemoryWithPriority(address:number,size:number,priority:'watch'|'timeline'|'background'|'control',signal?:AbortSignal):Promise<CppJLinkResult<{bytes:Uint8Array}>> {
    const r=await this.control<{data:string}>('read_memory',{address,byte_length:size},{priority,signal});
    return r.ok && r.data?{...r,data:{bytes:Buffer.from(r.data.data,'hex')}}:this.failure(r.message,r.errorCode);
  }
  async readMemoryBatch(reads:Array<{address:number;size:number}>,options:CppJLinkReadOptions={}):Promise<CppJLinkResult<{reads:Array<{address:number;bytes:Uint8Array}>}>> {
    const r=await this.control<{reads:Array<{address:number;data:string}>}>('read_batch',{reads:reads.map(r=>({address:r.address,byte_length:r.size}))},{...options,priority:options.priority || 'watch'});
    return r.ok && r.data?{...r,data:{reads:r.data.reads.map(v=>({address:v.address,bytes:Buffer.from(v.data,'hex')}))}}:this.failure(r.message,r.errorCode);
  }
  async writeMemory(address:number,bytes:Uint8Array):Promise<CppJLinkResult<{address:number;bytesWritten:number}>> {
    return this.writeMemoryWithPriority(address, bytes, 'control');
  }
  private async writeMemoryWithPriority(address:number,bytes:Uint8Array,priority:'control'|'background'):Promise<CppJLinkResult<{address:number;bytesWritten:number}>> {
    if (!Number.isInteger(address) || address < 0
      || bytes.length === 0 || bytes.length > 4096
      || address + bytes.length > 0x100000000) {
      return this.failure('RMLink write_memory requires uint32 address and non-zero length <= 4096', 'InvalidRequest');
    }
    const r=await this.control<{bytes_written:number}>('write_memory',{address,data:Buffer.from(bytes).toString('hex')},{priority});
    return r.ok && r.data?{...r,data:{address,bytesWritten:r.data.bytes_written}}:this.failure(r.message,r.errorCode);
  }
  async setBreakpoint(address:number) {
    const normalized=(address & ~1) >>> 0;
    const r=await this.control<{id:number}>('set_breakpoint',{address:normalized});
    if(r.ok && r.data && Number.isInteger(r.data.id)) {
      const physicalId=r.data.id;
      let logicalId=physicalId;
      while(this.breakpoints.has(logicalId)) logicalId++;
      this.breakpoints.set(logicalId,{physicalId,address:normalized});
      return {...r,data:{...r.data,id:logicalId}};
    }
    return r;
  }
  async clearBreakpoint(id:number) {
    const entry=this.breakpoints.get(id);
    const physicalId=entry ? entry.physicalId : id;
    const r=await this.control('clear_breakpoint',{id:physicalId});
    if(r.ok)this.breakpoints.delete(id);
    return r;
  }
  async clearAllBreakpoints() {
    for(const id of [...this.breakpoints.keys()]){const r=await this.clearBreakpoint(id);if(!r.ok)return r;}
    return this.success({});
  }
  async subscribe(kind:'memory_series'|'memory_snapshot'|'rtt_stream',config:SubscriptionConfig) {
    return this.scheduler.schedule(()=>this.subscribeSerial(kind,config),{priority:kind==='rtt_stream'?'background':'control'});
  }
  private async subscribeSerial(kind:'memory_series'|'memory_snapshot'|'rtt_stream',config:SubscriptionConfig) {
    if(!this.connected)throw new Error('RMLink owner unavailable');
    if(this.flashing)throw new Error('Flash operation owns the target');
    const r=await this.client.subscribe(kind,config);
    this.activeCaptures.set(r.subscription_id,r.capture_id);
    log.dll(`[rmlink] subscribed kind=${kind} subscription=${r.subscription_id} capture=${r.capture_id}`);
    if(!this.streamTask) {
      const abort=new AbortController();this.streamAbort=abort;
      // Store the task before entering the reader, including a reader that
      // throws immediately. Completed data readers must not block a later
      // explicit subscription from reopening the stream on the same owner.
      this.streamTask=Promise.resolve().then(async()=>{
        log.dll(`[rmlink] capture stream opened subscriptions=${JSON.stringify([...this.activeCaptures])}`);
        try { for await(const record of this.client.stream({signal:abort.signal})) {
          const sample=record.sample;
          if(this.activeCaptures.get(sample.subscriptionId)!==sample.captureId)continue;
          if(sample.kind===3 && sample.data) {
            const channel=sample.channel || 0, previous=this.rttData.get(channel) || Buffer.alloc(0);
            const combined=Buffer.concat([previous,Buffer.from(sample.data)]);
            this.rttCacheDropped+=Math.max(0,combined.length-65536);
            this.rttData.set(channel,combined.subarray(-65536));
          }
          for(const listener of this.listeners) {
            try{listener(sample);}catch{this.listeners.delete(listener);}
          }
        }
          if(!abort.signal.aborted)log.dll('[rmlink] capture stream ended; control owner retained');
        } catch(error) {
          if(!abort.signal.aborted)log.dll(`[rmlink] capture stream lost: ${String(error)}; control owner retained`);
        } finally {
          // Control/heartbeat requests establish whether the owner was lost.
          // EOF on this independent data stream alone cannot decide that.
          if(this.streamAbort===abort){
            this.streamTask=null;this.streamAbort=null;
            if(!abort.signal.aborted && this.connected && !this.flashing) {
              for(const listener of this.streamLostListeners) {
                try{listener();}catch{this.streamLostListeners.delete(listener);}
              }
            }
          }
        }
      });
    }
    return r;
  }
  onCapture(listener:(sample:CaptureSample)=>void) { this.listeners.add(listener);return ()=>this.listeners.delete(listener); }
  onCaptureStreamLost(listener:()=>void) { this.streamLostListeners.add(listener);return ()=>this.streamLostListeners.delete(listener); }
  async unsubscribe(id:number) {
    await this.scheduler.schedule(async()=>{
      await this.client.unsubscribe(id);this.activeCaptures.delete(id);
      if(!this.activeCaptures.size)await this.stopCaptureStream();
    },{priority:this.rttIds.has(id)?'background':'control'});
  }
  private async stopCaptureStream() {
    const task=this.streamTask,abort=this.streamAbort;abort?.abort();
    if(task)await task;
    if(this.streamAbort===abort){this.streamTask=null;this.streamAbort=null;}
  }
  getRttCapabilities(): RttCapabilities {
    if (!this.connected) {
      return unavailableRttCapabilities(this.kind, 'RMLink target owner is not connected');
    }
    return {
      ownerKind: this.kind,
      rttStart: rttCapability(true),
      rttEnumerate: rttCapability(true),
      rttUpRead: rttCapability(true),
      rttDownWrite: rttCapability(true),
      details: {
        transport: 'rmlink-service',
        subscriptions: true,
        registeredTarget: Boolean(this.flashTarget),
        requiresExplicitRamRanges: !this.flashTarget,
        writeMemoryAlignmentBytes: 4,
        rttDownWriteMode: 'aligned-word-rmw-within-down-buffer',
      },
    };
  }
  private resolveRttRamRanges(explicit?: readonly CmsisDapRttMemoryRange[], label = 'ramRanges'):
    { ok: true; ranges: CmsisDapRttMemoryRange[] } | { ok: false; result: CppJLinkResult<any> } {
    if (explicit !== undefined) {
      const checked = validateRttMemoryRanges(explicit, false, label);
      if (!checked.ok) return { ok: false, result: this.failure(checked.message, 'DapInvalidRequest') };
      return { ok: true, ranges: checked.normalized };
    }
    if (this.flashTarget) {
      return { ok: true, ranges: this.flashTarget.ramRegions.map(r => ({ address: r.address, size: r.size })) };
    }
    return {
      ok: false,
      result: this.failure('RMLink RTT requires a registered target or explicit ramRanges', 'UnsupportedCapability'),
    };
  }
  async startRtt(controlBlockAddress?:number,options?:CmsisDapRttStartOptions) {
    if(controlBlockAddress===undefined)return this.failure('RTT control block address required','InvalidConfiguration');
    if(!Number.isInteger(controlBlockAddress) || controlBlockAddress<=0 || controlBlockAddress>0xFFFFFFFF) {
      return this.failure('RTT control block address must be a positive uint32','DapInvalidRequest');
    }
    const resolved=this.resolveRttRamRanges(options?.ramRanges);
    if(!resolved.ok)return resolved.result;
    // The probe accepts a subscription before its first read. Missing RTT magic
    // then pauses that slot indefinitely. Let the coordinator retry the read-only
    // header check until firmware publishes the ID, before starting the stream.
    const started=await this.rttMemoryEngine.start(controlBlockAddress,resolved.ranges);
    if(!started.ok)return started;
    if(!options?.memoryBacked) {
      try {
        const r=await this.subscribe('rtt_stream',{control_block_address:controlBlockAddress});
        this.rttIds.add(r.subscription_id);
      } catch(error) {
        this.rttMemoryEngine.stop();
        return this.failure(String(error),'RMLinkRttFailed');
      }
    }
    this.rttControlBlockAddress=controlBlockAddress;
    this.rttCustomRamRanges=options?.ramRanges!==undefined?resolved.ranges:undefined;
    this.rttMemoryOnly=options?.memoryBacked===true;
    return this.success(this.rttMemoryOnly?{controlBlockAddress,memoryBacked:true}:{});
  }
  async enumerateRtt(controlBlockAddress?:number,options?:CmsisDapRttEnumOptions):Promise<CppJLinkResult<CmsisDapRttEnumResult>> {
    if(!this.connected)return this.failure('RMLink owner unavailable','NativeOwnerLost');
    let cbAddr:number;
    if(controlBlockAddress!==undefined) {
      if(!Number.isInteger(controlBlockAddress) || controlBlockAddress<=0 || controlBlockAddress>0xFFFFFFFF) {
        return this.failure('RMLink enumerateRtt controlBlockAddress must be a positive uint32','DapInvalidRequest');
      }
      cbAddr=controlBlockAddress>>>0;
    } else if(this.rttControlBlockAddress!==undefined) {
      cbAddr=this.rttControlBlockAddress;
    } else {
      return this.failure('RMLink enumerateRtt requires controlBlockAddress when RTT is not started','RttInvalidControlBlock');
    }
    const ram=this.resolveRttRamRanges(options?.ramRanges??this.rttCustomRamRanges);
    if(!ram.ok)return ram.result;
    let roRanges:CmsisDapRttMemoryRange[]=[];
    if(options?.roRanges!==undefined) {
      const roChecked=validateRttMemoryRanges(options.roRanges,true,'roRanges');
      if(!roChecked.ok)return this.failure(roChecked.message,'DapInvalidRequest');
      roRanges=roChecked.normalized;
    } else if(this.flashTarget) {
      roRanges=[{address:this.flashTarget.flashBase,size:this.flashTarget.flashSize}];
    }
    const timeoutMs=options?.timeoutMs??2000;
    const res=await this.rttMemoryEngine.enumerate(cbAddr,ram.ranges,roRanges,timeoutMs);
    if(res.ok && res.data && !isValidRttEnumResult(res.data)) {
      return this.failure('RMLink enumerateRtt returned a malformed result','MalformedResponse');
    }
    return res;
  }
  async stopRtt() {
    for(const id of this.rttIds)await this.unsubscribe(id);
    this.rttIds.clear();this.rttData.clear();
    this.rttMemoryEngine.stop();this.rttMemoryOnly=false;
    return this.success({});
  }
  async readRtt(channel:number,size:number,options?:CppJLinkReadOptions) {
    if(!this.connected)return this.failure<{bytes:Uint8Array}>('RMLink owner unavailable','NativeOwnerLost');
    if(channel===0 && !this.rttMemoryOnly && this.rttIds.size>0) {
      const data=this.rttData.get(channel)||Buffer.alloc(0);
      const bytes=data.subarray(0,size);
      this.rttData.set(channel,data.subarray(bytes.length));
      const res=this.success({bytes,bufferIndex:0,requestedBytes:size,readBytes:bytes.length,committedBytes:bytes.length});
      res.diagnostics={transport:'rmlink-rtt-stream',cacheDroppedBytes:this.rttCacheDropped};
      return res;
    }
    if(!this.rttMemoryEngine.isStarted) {
      if(this.rttControlBlockAddress===undefined)return this.failure<{bytes:Uint8Array}>('RTT is not started','RttStopped');
      const ram=this.resolveRttRamRanges(this.rttCustomRamRanges);
      if(!ram.ok)return ram.result;
      const started=await this.rttMemoryEngine.start(this.rttControlBlockAddress,ram.ranges);
      if(!started.ok)return started as unknown as CppJLinkResult<{bytes:Uint8Array}>;
    }
    return this.rttMemoryEngine.readUp(channel,size,options?.signal);
  }
  async writeRtt(bufferIndex:number,bytes:Uint8Array,options?:CmsisDapRttWriteOptions):Promise<CppJLinkResult<CmsisDapRttWriteResult>> {
    if(!this.connected)return this.failure<CmsisDapRttWriteResult>('RMLink owner unavailable','NativeOwnerLost');
    let cbAddr:number;
    if(options?.controlBlockAddress!==undefined) {
      if(!Number.isInteger(options.controlBlockAddress) || options.controlBlockAddress<=0 || options.controlBlockAddress>0xFFFFFFFF) {
        return this.failure('RMLink RTT control block address must be a positive uint32','DapInvalidRequest');
      }
      cbAddr=options.controlBlockAddress>>>0;
    } else if(this.rttControlBlockAddress!==undefined) {
      cbAddr=this.rttControlBlockAddress;
    } else {
      return this.failure('RMLink writeRtt requires controlBlockAddress when RTT is not started','RttInvalidControlBlock');
    }
    const ram=this.resolveRttRamRanges(options?.ramRanges??this.rttCustomRamRanges);
    if(!ram.ok)return ram.result;
    const timeoutMs=options?.timeoutMs??2000;
    const run = this.rttWriteChain.then(async () => {
      if (!this.connected) return this.failure<CmsisDapRttWriteResult>('RMLink owner unavailable', 'NativeOwnerLost');
      const res = await this.rttMemoryEngine.writeDown(cbAddr, ram.ranges, bufferIndex, bytes, timeoutMs);
      if (res.ok && res.data && !isValidRttWriteResult(res.data, bytes.length, bufferIndex)) {
        return this.failure<CmsisDapRttWriteResult>('RMLink writeRtt returned a malformed result', 'MalformedResponse');
      }
      return res;
    });
    this.rttWriteChain = run.then(() => undefined, () => undefined);
    return run;
  }
  async flash(elfPath:string,device:string,options:CmsisDapFlashOptions={}):Promise<CppJLinkResult<CmsisDapFlashResult>> {
    if(!this.connected)return this.failure('RMLink owner unavailable','NativeOwnerLost');
    if(this.flashing)return this.failure('Flash operation already running','RequestBusy');
    this.flashing=true;
    try {
      const target=resolveFlashTarget(device);
      if(this.flashTarget?.name!==target.name)return this.failure('Flash target differs from the connected shared-package target','TargetMismatch');
      if(options.signal?.aborted)return this.failure('Flash cancelled','RequestCancelled');
      const segments=parseElf32LoadSegments(await readFile(elfPath));
      const sectors=calculateEraseSectors(segments,target);
      const ranges=coalesceFlashProgramRanges(segments,target);
      if(!sectors.length)return this.failure('ELF has no supported Flash load bytes','InvalidConfiguration');
      const groups:Array<{address:number;size:number}>=[];
      for(const sector of sectors) {
        const previous=groups[groups.length-1];
        if(previous && previous.address+previous.size===sector.address)previous.size+=sector.size;
        else groups.push({address:sector.address,size:sector.size});
      }
      const images=groups.map(group=>{
        const image=Buffer.alloc(group.size,0xff);
        for(const range of ranges) {
          const first=Math.max(group.address,range.address),last=Math.min(group.address+group.size,range.address+range.bytes.length);
          if(first<last)image.set(range.bytes.subarray(first-range.address,last-range.address),first-group.address);
        }
        return {...group,image};
      });
      const result=await this.scheduler.schedule(async()=>{
        try {
          const jobs:Array<Record<string,unknown>>=[];
          for(let i=0;i<images.length;i++) {
            const group=images[i];
            const reportProgress=createRMLinkFlashProgressReporter(group.address,group.size,
              sectors.filter(sector=>sector.address>=group.address && sector.address<group.address+group.size),
              message=>{
                log.dll(`[cmsis-dap] [rmlink] ${message}`);
                try {options.onProgress?.(message);} catch {}
              });
            const job=await this.client.flashImage(group.image,group.address,options.signal,{
              resetAfter:i===images.length-1,sectorPipeline:true,skipUnchanged:true,timeoutMs:660000,onProgress:reportProgress,
            });
            if(job.verified!==true)throw new Error('Flash did not report a complete image verification');
            reportProgress({...job,phase:'complete'});
            jobs.push(job);
          }
          return {...jobs[jobs.length-1],verified:true,jobs};
        }
        finally {
          // COMMIT stops board subscriptions. End the corresponding local
          // generation too, so subscriptions after Flash open a fresh stream.
          for(const id of this.activeCaptures.keys())await this.client.unsubscribe(id).catch(()=>{});
          await this.stopCaptureStream();this.activeCaptures.clear();
          this.rttIds.clear();this.rttData.clear();
          this.rttMemoryEngine.stop();this.rttMemoryOnly=false;
        }
      },{priority:'control'});
        if(result.verified!==true)throw new Error('Flash did not report a complete image verification');
        this.breakpoints.clear();this.rttIds.clear();this.rttData.clear();
        this.activeCaptures.clear();
        const erasedSectors=sectors.filter(sector=>result.jobs.some((job,i)=>{
          const group=images[i];
          return sector.address>=group.address && sector.address<group.address+group.size &&
            (!Array.isArray(job.changed_sectors) || job.changed_sectors.includes(sector.address));
        }));
        return this.success({success:true,message:'RMLink service verified the complete image',
          reports:[],erasedSectors,target,diagnostics:result});
    }catch(error){
      const failure=error as {name?:string;errorCode?:string;code?:string;ownerLost?:boolean;httpStatus?:number;details?:{progress?:Record<string,unknown>}};
      if(failure.ownerLost)this.connected=false;
      const errorCode=failure.errorCode==='FlashCancelled' || failure.name==='AbortError'?'RequestCancelled':failure.ownerLost?'NativeOwnerLost':failure.errorCode || failure.code || 'OutcomeUnknown';
      const diagnostics={elfPath,device,httpStatus:failure.httpStatus,progress:failure.details?.progress};
      log.dll(`[rmlink] flash failed ${JSON.stringify({errorCode,error:String(error),...diagnostics})}`,{persist:true});
      return {...this.failure<CmsisDapFlashResult>(String(error),errorCode),diagnostics};
    }finally{this.flashing=false;}
  }
  private static inRange(pc:number,start?:number,end?:number):boolean {
    return start!==undefined && end!==undefined && start!==0 && end>start && pc>=start && pc<end;
  }
  private static decodeThumbHalfwords(hw1:number,hw2:number):{width:2|4;call:boolean;branch:boolean;classification:'call'|'branch'|'nonControl'} {
    const is32Bit=(hw1 & 0xF800)===0xE800 || (hw1 & 0xF800)===0xF000 || (hw1 & 0xF800)===0xF800;
    const width:2|4 = is32Bit ? 4 : 2;
    const blImmediate=(hw1 & 0xF800)===0xF000 && (hw2 & 0xD000)===0xD000;
    const blxImmediate=(hw1 & 0xF800)===0xF000 && (hw2 & 0xD001)===0xC000;
    const call=(hw1 & 0xFF87)===0x4780 || blImmediate || blxImmediate;
    const branch=(!is32Bit && ((hw1 & 0xF000)===0xD000 || (hw1 & 0xF800)===0xE000 || (hw1 & 0xF500)===0xB100))
      || (is32Bit && (hw1 & 0xF800)===0xF000 && (hw2 & 0xC000)===0x8000);
    return {width,call,branch,classification:call?'call':branch?'branch':'nonControl'};
  }
  private async readInstructionBytesRaw(pc:number):Promise<CppJLinkResult<Uint8Array>> {
    const normalized=(pc & ~1) >>> 0;
    const offset=normalized & 3;
    if(offset===0) {
      const r=await this.rawTarget<{data:string}>('read_memory',{address:normalized,byte_length:4});
      if(!r.ok || !r.data)return this.failure(r.message,r.errorCode,r.targetState,r.elapsedMs);
      const bytes=Buffer.from(r.data.data,'hex');
      if(bytes.length<4)return this.failure('instruction read returned fewer than four bytes','StepReadInstructionFailed');
      return this.success(bytes);
    }
    const aligned=(normalized & ~3) >>> 0;
    const atFlashEnd=this.flashTarget!==null
      && normalized===((this.flashTarget.flashBase + this.flashTarget.flashSize - 2) >>> 0);
    if(atFlashEnd || aligned + 8 > 0x100000000) {
      const r=await this.rawTarget<{data:string}>('read_memory',{address:aligned,byte_length:4});
      if(!r.ok || !r.data)return this.failure(r.message,r.errorCode,r.targetState,r.elapsedMs);
      const bytes=Buffer.from(r.data.data,'hex');
      if(bytes.length<4)return this.failure('instruction read returned fewer than four bytes','StepReadInstructionFailed');
      const hw1=bytes[2] | (bytes[3] << 8);
      if((hw1 & 0xF800)===0xE800 || (hw1 & 0xF800)===0xF000 || (hw1 & 0xF800)===0xF800) {
        return this.failure('32-bit instruction crosses end of readable memory','StepReadInstructionFailed');
      }
      return this.success(Uint8Array.from([bytes[2],bytes[3],0,0]));
    }
    const r=await this.rawTarget<{data:string}>('read_memory',{address:aligned,byte_length:8});
    if(!r.ok || !r.data)return this.failure(r.message,r.errorCode,r.targetState,r.elapsedMs);
    const bytes=Buffer.from(r.data.data,'hex');
    if(bytes.length<6)return this.failure('instruction read returned fewer than four bytes','StepReadInstructionFailed');
    return this.success(bytes.subarray(2,6));
  }
  private async decodeInstructionRaw(pc:number):Promise<CppJLinkResult<{width:2|4;call:boolean;branch:boolean;classification:'call'|'branch'|'nonControl'}>> {
    const raw=await this.readInstructionBytesRaw(pc);
    if(!raw.ok || !raw.data)return this.failure(raw.message,raw.errorCode,raw.targetState,raw.elapsedMs);
    const hw1=raw.data[0] | (raw.data[1] << 8);
    const hw2=raw.data[2] | (raw.data[3] << 8);
    return this.success(RMLinkTargetChannel.decodeThumbHalfwords(hw1,hw2));
  }
  private async disableUserBreakpointsAtRaw(pc:number):Promise<
    {ok:true;disabled:Array<{logicalId:number;address:number}>} |
    {ok:false;result:CppJLinkResult<any>}
  > {
    const normalized=(pc & ~1) >>> 0;
    const disabled:Array<{logicalId:number;address:number}>=[];
    for(const [logicalId,entry] of this.breakpoints.entries()) {
      if(entry.address!==normalized)continue;
      const cleared=await this.rawTarget('clear_breakpoint',{id:entry.physicalId});
      if(!cleared.ok) {
        if(this.connected && disabled.length>0) {
          const rollback=await this.restoreUserBreakpointsRaw(disabled);
          if(!rollback.ok)return {ok:false,result:this.failure(`failed to restore user breakpoints after partial disable: ${rollback.message}`,this.connected?'StepCleanupFailed':'NativeOwnerLost')};
        }
        return {ok:false,result:cleared};
      }
      disabled.push({logicalId,address:entry.address});
    }
    return {ok:true,disabled};
  }
  private async restoreUserBreakpointsRaw(disabled:Array<{logicalId:number;address:number}>):Promise<CppJLinkResult<Record<string,never>>> {
    let firstError:CppJLinkResult<any>|null=null;
    for(const item of disabled) {
      if(!this.connected)return this.failure('RMLink owner unavailable','NativeOwnerLost','Disconnected');
      const restored=await this.rawTarget<{id:number}>('set_breakpoint',{address:item.address});
      if(restored.ok && restored.data && Number.isInteger(restored.data.id)) {
        this.breakpoints.set(item.logicalId,{physicalId:restored.data.id,address:item.address});
      } else if(!firstError) {
        firstError=restored;
      }
    }
    if(firstError)return this.failure(firstError.message,this.connected?'StepCleanupFailed':'NativeOwnerLost',firstError.targetState);
    return this.success({});
  }
  private hasActiveUserBreakpointAt(address:number,disabled:Array<{logicalId:number;address:number}>):boolean {
    const normalized=(address & ~1) >>> 0;
    const disabledIds=new Set(disabled.map(d=>d.logicalId));
    for(const [logicalId,entry] of this.breakpoints.entries()) {
      if(!disabledIds.has(logicalId) && entry.address===normalized)return true;
    }
    return false;
  }
  private async stepPreservingUsersRaw(pc:number):Promise<{
    result:CppJLinkResult<any>;
    executeMs:number;
    cleanupMs:number;
    cleanupOk:boolean;
  }> {
    const disableRes=await this.disableUserBreakpointsAtRaw(pc);
    if(!disableRes.ok)return {result:disableRes.result,executeMs:0,cleanupMs:0,cleanupOk:false};
    const execBegin=performance.now();
    const stepRes=await this.rawTarget('step');
    const executeMs=performance.now()-execBegin;
    const cleanupBegin=performance.now();
    const restoreRes=disableRes.disabled.length>0 && this.connected
      ? await this.restoreUserBreakpointsRaw(disableRes.disabled)
      : this.success({});
    const cleanupMs=performance.now()-cleanupBegin;
    if(!restoreRes.ok) {
      return {result:this.failure(restoreRes.message,this.connected?'StepCleanupFailed':'NativeOwnerLost',restoreRes.targetState),executeMs,cleanupMs,cleanupOk:false};
    }
    if(!stepRes.ok)return {result:stepRes,executeMs,cleanupMs,cleanupOk:true};
    if(stepRes.targetState!=='Halted') {
      return {result:this.failure(`RMLink step returned ${stepRes.targetState}`,'TargetStateInvalid',stepRes.targetState),executeMs,cleanupMs,cleanupOk:true};
    }
    return {result:stepRes,executeMs,cleanupMs,cleanupOk:true};
  }
  private async runToAddressRaw(
    currentPc:number,
    targetAddress:number,
    timeoutMs:number,
    notifyResumed:()=>void,
  ):Promise<{
    ok:boolean;
    pcAfter?:number;
    stopReason?:string;
    temporaryBreakpointCount:number;
    sharedUserSlot:boolean;
    cleanupOk:boolean;
    executeMs:number;
    waitMs:number;
    cleanupMs:number;
    errorCode?:string;
    message?:string;
    targetState:CppJLinkResult<any>['targetState'];
    recoveredHalt?:boolean;
  }> {
    const normalizedTarget=(targetAddress & ~1) >>> 0;
    const disableRes=await this.disableUserBreakpointsAtRaw(currentPc);
    if(!disableRes.ok) {
      return {
        ok:false,temporaryBreakpointCount:0,sharedUserSlot:false,cleanupOk:true,
        executeMs:0,waitMs:0,cleanupMs:0,
        errorCode:disableRes.result.errorCode,message:disableRes.result.message,targetState:disableRes.result.targetState,
      };
    }
    const disabled=disableRes.disabled;
    const sharedUserSlot=this.hasActiveUserBreakpointAt(normalizedTarget,disabled);
    let tempPhysicalId:number|undefined;
    if(!sharedUserSlot) {
      const setRes=await this.rawTarget<{id:number}>('set_breakpoint',{address:normalizedTarget});
      if(!setRes.ok || !setRes.data || !Number.isInteger(setRes.data.id)) {
        const cleanupBegin=performance.now();
        const restoreRes=disabled.length>0 && this.connected
          ? await this.restoreUserBreakpointsRaw(disabled)
          : this.success({});
        const cleanupMs=performance.now()-cleanupBegin;
        if(!restoreRes.ok) {
          return {
            ok:false,temporaryBreakpointCount:0,sharedUserSlot:false,cleanupOk:false,
            executeMs:0,waitMs:0,cleanupMs,
            errorCode:this.connected?'StepCleanupFailed':'NativeOwnerLost',message:restoreRes.message,targetState:restoreRes.targetState,
          };
        }
        const errorCode=/No free FPB comparator/i.test(setRes.message)
          ? 'BreakpointResourceExhausted'
          : (setRes.errorCode || 'BreakpointSetFailed');
        return {
          ok:false,temporaryBreakpointCount:0,sharedUserSlot:false,cleanupOk:true,
          executeMs:0,waitMs:0,cleanupMs,
          errorCode,message:setRes.message,targetState:setRes.targetState,
        };
      }
      tempPhysicalId=setRes.data.id;
    }
    const temporaryBreakpointCount=sharedUserSlot?0:1;

    const execBegin=performance.now();
    const runRes=await this.rawTarget('run');
    const executeMs=performance.now()-execBegin;

    let operationOk=runRes.ok;
    let opErrorCode=runRes.errorCode;
    let opMessage=runRes.message;
    let opTargetState:CppJLinkResult<any>['targetState']=runRes.targetState;
    const waitBegin=performance.now();
    if(operationOk && runRes.targetState!=='Halted') {
      notifyResumed();
      const deadline=performance.now()+timeoutMs;
      while(true) {
        const stateRes=await this.rawTarget<{state:string;dhcsr?:number}>('state');
        if(!stateRes.ok) {
          operationOk=false;opErrorCode=stateRes.errorCode;opMessage=stateRes.message;opTargetState=stateRes.targetState;
          break;
        }
        if(stateRes.targetState==='Halted') {
          opTargetState='Halted';
          break;
        }
        if(performance.now()>=deadline) {
          operationOk=false;
          opErrorCode='StepTimeout';
          opMessage='target did not halt at the temporary breakpoint before timeout';
          opTargetState='Running';
          break;
        }
        await new Promise<void>(resolve=>setTimeout(resolve,5));
      }
    }
    const waitMs=performance.now()-waitBegin;

    let recoveredPc:number|undefined;
    let recoveredHalt=false;
    if(!operationOk && this.connected) {
      const haltRes=await this.rawTarget('halt');
      if(haltRes.ok && haltRes.targetState==='Halted') {
        const pcRes=await this.rawTarget<{value:number}>('read_register',{index:15});
        if(pcRes.ok && pcRes.data) {
          recoveredPc=pcRes.data.value >>> 0;
          recoveredHalt=true;
          opTargetState='Halted';
        }
      }
    }

    const cleanupBegin=performance.now();
    let clearTempOk=true;
    let clearTempMessage='';
    if(tempPhysicalId!==undefined && this.connected) {
      const cleared=await this.rawTarget('clear_breakpoint',{id:tempPhysicalId});
      if(!cleared.ok) { clearTempOk=false; clearTempMessage=cleared.message; }
    }
    const restoreRes=disabled.length>0 && this.connected
      ? await this.restoreUserBreakpointsRaw(disabled)
      : this.success({});
    const cleanupMs=performance.now()-cleanupBegin;
    const cleanupOk=clearTempOk && restoreRes.ok && (this.connected || (tempPhysicalId===undefined && disabled.length===0));

    if(!this.connected) {
      return {
        ok:false,temporaryBreakpointCount,sharedUserSlot,cleanupOk:false,
        executeMs,waitMs,cleanupMs,
        errorCode:'NativeOwnerLost',message:opMessage || clearTempMessage || restoreRes.message || 'RMLink owner unavailable',
        targetState:'Disconnected',
      };
    }
    if(!cleanupOk) {
      return {
        ok:false,pcAfter:recoveredPc,stopReason:recoveredHalt?'RecoveryHalt':undefined,
        temporaryBreakpointCount,sharedUserSlot,cleanupOk:false,
        executeMs,waitMs,cleanupMs,
        errorCode:'StepCleanupFailed',message:clearTempOk?restoreRes.message:clearTempMessage,
        targetState:recoveredHalt?'Halted':'Error',recoveredHalt,
      };
    }
    if(!operationOk) {
      return {
        ok:false,pcAfter:recoveredPc,stopReason:recoveredHalt?'RecoveryHalt':undefined,
        temporaryBreakpointCount,sharedUserSlot,cleanupOk:true,
        executeMs,waitMs,cleanupMs,
        errorCode:opErrorCode,message:opMessage,targetState:opTargetState,recoveredHalt,
      };
    }

    const pcRes=await this.rawTarget<{value:number}>('read_register',{index:15});
    if(!pcRes.ok || !pcRes.data) {
      return {
        ok:false,temporaryBreakpointCount,sharedUserSlot,cleanupOk:true,
        executeMs,waitMs,cleanupMs,
        errorCode:pcRes.errorCode,message:pcRes.message,targetState:pcRes.targetState,
      };
    }
    const pcAfter=pcRes.data.value >>> 0;
    const stopReason=((pcAfter & ~1) >>> 0)===normalizedTarget ? 'TemporaryBreakpoint' : 'Breakpoint';
    return {
      ok:true,pcAfter,stopReason,temporaryBreakpointCount,sharedUserSlot,cleanupOk:true,
      executeMs,waitMs,cleanupMs,targetState:'Halted',
    };
  }
  async stepIntoInstruction():Promise<CppJLinkResult<NativeStepIntoDiagnostics>> {
    return this.runControlSection(async()=>{
      const begin=performance.now();
      const readBegin=performance.now();
      const before=await this.rawTarget<{value:number}>('read_register',{index:15});
      if(!before.ok || !before.data)return this.failure(before.message,before.errorCode,before.targetState,Math.round(performance.now()-begin));
      const pcBefore=before.data.value >>> 0;
      const stepped=await this.stepPreservingUsersRaw(pcBefore);
      if(!stepped.result.ok)return this.failure(stepped.result.message,stepped.result.errorCode,stepped.result.targetState,Math.round(performance.now()-begin));
      const after=await this.rawTarget<{value:number}>('read_register',{index:15});
      const readPcMs=performance.now()-readBegin-stepped.executeMs-stepped.cleanupMs;
      if(!after.ok || !after.data)return this.failure(after.message,after.errorCode,after.targetState,Math.round(performance.now()-begin));
      const totalMs=performance.now()-begin;
      return this.success({
        pcBefore,pcAfter:after.data.value >>> 0,classification:'instruction',instructions:1,cleanupOk:true,
        stopReason:'SingleStep',phase:'instruction',
        timings:{haltMs:0,readPcMs:Math.max(0,readPcMs),decodeMs:0,executeMs:stepped.executeMs,waitMs:0,cleanupMs:stepped.cleanupMs,totalMs},
      },'Halted',Math.round(totalMs));
    });
  }
  async stepIntoSourceLine(request:NativeStepIntoSourceLineRequest={}):Promise<CppJLinkResult<NativeStepIntoDiagnostics>> {
    return this.runControlSection(async()=>{
      const begin=performance.now();
      const max=Math.min(256,Math.max(1,Math.trunc(request.maxInstructionSteps||128)));
      let readPcMs=0,decodeMs=0,executeMs=0,cleanupMs=0;
      const r0=performance.now();
      const initial=await this.rawTarget<{value:number}>('read_register',{index:15});
      readPcMs+=performance.now()-r0;
      if(!initial.ok || !initial.data)return this.failure(initial.message,initial.errorCode,initial.targetState,Math.round(performance.now()-begin));
      const pcBefore=initial.data.value >>> 0;
      let pcAfter=pcBefore;
      const trace:Array<{pc:number;classification:string;call:boolean}>=[];
      for(let i=0;i<max;i++) {
        const d0=performance.now();
        const decoded=await this.decodeInstructionRaw(pcAfter);
        decodeMs+=performance.now()-d0;
        if(!decoded.ok || !decoded.data)return this.failure(decoded.message,decoded.errorCode,decoded.targetState,Math.round(performance.now()-begin));
        const insn=decoded.data;
        trace.push({pc:pcAfter,classification:insn.classification,call:insn.call});
        const stepped=await this.stepPreservingUsersRaw(pcAfter);
        executeMs+=stepped.executeMs;cleanupMs+=stepped.cleanupMs;
        if(!stepped.result.ok)return this.failure(stepped.result.message,stepped.result.errorCode,stepped.result.targetState,Math.round(performance.now()-begin));
        const r1=performance.now();
        const nextPc=await this.rawTarget<{value:number}>('read_register',{index:15});
        readPcMs+=performance.now()-r1;
        if(!nextPc.ok || !nextPc.data)return this.failure(nextPc.message,nextPc.errorCode,nextPc.targetState,Math.round(performance.now()-begin));
        pcAfter=nextPc.data.value >>> 0;
        const instructions=i+1;
        if(insn.call || !RMLinkTargetChannel.inRange(pcAfter,request.lineStart,request.lineEnd)) {
          const totalMs=performance.now()-begin;
          const classification=insn.call?'call':insn.branch?'branch':'sourceBoundary';
          return this.success({
            pcBefore,pcAfter,classification,instructions,cleanupOk:true,
            stopReason:'SingleStep',phase:'sourceLine',trace,
            timings:{haltMs:0,readPcMs,decodeMs,executeMs,waitMs:0,cleanupMs,totalMs},
            ...(insn.call?{enteredCall:true}:{}),
          } as NativeStepIntoDiagnostics,'Halted',Math.round(totalMs));
        }
      }
      return this.failure(
        'source step into remained in the line range after the instruction limit',
        'SourceLineStepLimitExceeded','Halted',Math.round(performance.now()-begin),
      );
    });
  }
  async stepOverSourceLine(request:NativeStepOverRequest={},onStepResumed?:()=>void):Promise<CppJLinkResult<NativeStepOverDiagnostics>> {
    return this.runControlSection(async()=>{
      const begin=performance.now();
      const max=Math.min(256,Math.max(1,Math.trunc(request.maxInstructionSteps||128)));
      const rawTimeout=request.timeoutMs ?? request.waitTimeoutMs ?? 10000;
      const timeoutMs=Math.min(10000,Math.max(1,Math.trunc(Number.isFinite(rawTimeout)?rawTimeout:10000)));
      let readPcMs=0,decodeMs=0,executeMs=0,waitMs=0,cleanupMs=0;
      let resumedNotified=false;
      const notifyResumed=()=>{
        if(resumedNotified)return;
        resumedNotified=true;
        try { onStepResumed?.(); } catch {}
      };
      const r0=performance.now();
      const initial=await this.rawTarget<{value:number}>('read_register',{index:15});
      readPcMs+=performance.now()-r0;
      if(!initial.ok || !initial.data)return this.failure(initial.message,initial.errorCode,initial.targetState,Math.round(performance.now()-begin));
      const pcBefore=initial.data.value >>> 0;
      let pcAfter=pcBefore;
      let classification='singleStep';
      let stopReason='SingleStep';
      let temporaryBreakpointCount=0;
      for(let i=0;i<max;i++) {
        const d0=performance.now();
        const decoded=await this.decodeInstructionRaw(pcAfter);
        decodeMs+=performance.now()-d0;
        if(!decoded.ok || !decoded.data)return this.failure(decoded.message,decoded.errorCode,decoded.targetState,Math.round(performance.now()-begin));
        const insn=decoded.data;
        if(insn.call) {
          classification='callReturnBreakpoint';
          const returnAddress=(((pcAfter & ~1) + insn.width) >>> 0);
          const runResult=await this.runToAddressRaw(pcAfter,returnAddress,timeoutMs,notifyResumed);
          executeMs+=runResult.executeMs;waitMs+=runResult.waitMs;cleanupMs+=runResult.cleanupMs;
          temporaryBreakpointCount+=runResult.temporaryBreakpointCount;
          if(!runResult.ok) {
            const totalMs=performance.now()-begin;
            const failureData:NativeStepOverDiagnostics|undefined=runResult.recoveredHalt && runResult.pcAfter!==undefined
              ? {
                  pcBefore,pcAfter:runResult.pcAfter,classification:'recoveredHalt',
                  instructions:i+1,temporaryBreakpointCount,cleanupOk:runResult.cleanupOk,
                  stopReason:'RecoveryHalt',
                  timings:{haltMs:0,readPcMs,decodeMs,executeMs,waitMs,cleanupMs,totalMs},
                }
              : undefined;
            return this.failure(
              runResult.message || 'RMLink step-over call execution failed',
              runResult.errorCode || 'CmsisDapSourceStepFailed',
              runResult.targetState,Math.round(totalMs),failureData,
            );
          }
          pcAfter=runResult.pcAfter!;
          stopReason=runResult.stopReason || 'TemporaryBreakpoint';
        } else {
          const stepped=await this.stepPreservingUsersRaw(pcAfter);
          executeMs+=stepped.executeMs;cleanupMs+=stepped.cleanupMs;
          if(!stepped.result.ok)return this.failure(stepped.result.message,stepped.result.errorCode,stepped.result.targetState,Math.round(performance.now()-begin));
          const r1=performance.now();
          const nextPc=await this.rawTarget<{value:number}>('read_register',{index:15});
          readPcMs+=performance.now()-r1;
          if(!nextPc.ok || !nextPc.data)return this.failure(nextPc.message,nextPc.errorCode,nextPc.targetState,Math.round(performance.now()-begin));
          pcAfter=nextPc.data.value >>> 0;
          classification=insn.branch?'branchSingleStep':'singleStep';
          stopReason='SingleStep';
        }
        const instructions=i+1;
        if(stopReason==='Breakpoint' || !RMLinkTargetChannel.inRange(pcAfter,request.lineStart,request.lineEnd)) {
          const totalMs=performance.now()-begin;
          return this.success({
            pcBefore,pcAfter,classification,instructions,temporaryBreakpointCount,
            cleanupOk:true,stopReason,
            timings:{haltMs:0,readPcMs,decodeMs,executeMs,waitMs,cleanupMs,totalMs},
          },'Halted',Math.round(totalMs));
        }
      }
      return this.failure(
        'source step over remained in the line range after the instruction limit',
        'SourceLineStepLimitExceeded','Halted',Math.round(performance.now()-begin),
      );
    });
  }
  async stepOut(request:NativeStepOutRequest,onStepResumed?:()=>void):Promise<CppJLinkResult<NativeStepOutDiagnostics>> {
    return this.runControlSection(async()=>{
      const begin=performance.now();
      const functionStart=request?.functionStart ?? 0;
      const functionEnd=request?.functionEnd ?? 0;
      if(!Number.isInteger(functionStart) || !Number.isInteger(functionEnd) || functionStart<=0 || functionEnd<=functionStart) {
        return this.failure('stepOut requires a non-empty current function range','StepOutFunctionRangeInvalid');
      }
      const rawTimeout=request.timeoutMs ?? request.waitTimeoutMs ?? 10000;
      const timeoutMs=Math.min(10000,Math.max(1,Math.trunc(Number.isFinite(rawTimeout)?rawTimeout:10000)));
      const r0=performance.now();
      const pcRes=await this.rawTarget<{value:number}>('read_register',{index:15});
      if(!pcRes.ok || !pcRes.data)return this.failure(pcRes.message,pcRes.errorCode,pcRes.targetState,Math.round(performance.now()-begin));
      const lrRes=await this.rawTarget<{value:number}>('read_register',{index:14});
      if(!lrRes.ok || !lrRes.data)return this.failure(lrRes.message,lrRes.errorCode,lrRes.targetState,Math.round(performance.now()-begin));
      const spRes=await this.rawTarget<{value:number}>('read_register',{index:13});
      if(!spRes.ok || !spRes.data)return this.failure(spRes.message,spRes.errorCode,spRes.targetState,Math.round(performance.now()-begin));
      let readPcMs=performance.now()-r0;
      const pcBefore=pcRes.data.value >>> 0;
      const lr=lrRes.data.value >>> 0;
      const sp=spRes.data.value >>> 0;
      if(!RMLinkTargetChannel.inRange(pcBefore,functionStart,functionEnd)) {
        return this.failure('current PC is outside the supplied function range','StepOutPcOutsideFunction','Halted',Math.round(performance.now()-begin));
      }

      let returnAddress=0;
      let isExceptionReturn=false;
      const d0=performance.now();
      if(((lr & 0xFFFFFF00) >>> 0)===0xFFFFFF00) {
        isExceptionReturn=true;
        const stackReg=(lr & 4)!==0 ? 18 : 17;
        const frameSpRes=await this.rawTarget<{value:number}>('read_register',{index:stackReg});
        if(!frameSpRes.ok || !frameSpRes.data)return this.failure(frameSpRes.message,frameSpRes.errorCode,frameSpRes.targetState,Math.round(performance.now()-begin));
        const frameSp=frameSpRes.data.value >>> 0;
        if(frameSp===0 || (frameSp & 3)!==0) {
          return this.failure('exception frame SP is zero or unaligned','StepOutExceptionFrameInvalid','Halted',Math.round(performance.now()-begin));
        }
        const stackedPcRes=await this.rawTarget<{data:string}>('read_memory',{address:(frameSp + 24) >>> 0,byte_length:4});
        if(!stackedPcRes.ok || !stackedPcRes.data) {
          return this.failure(
            this.connected?'failed to read the exception frame return PC':stackedPcRes.message,
            this.connected?'StepOutExceptionFrameInvalid':'NativeOwnerLost',
            stackedPcRes.targetState,Math.round(performance.now()-begin),
          );
        }
        const raw=Buffer.from(stackedPcRes.data.data,'hex');
        if(raw.length<4)return this.failure('failed to read the exception frame return PC','StepOutExceptionFrameInvalid','Halted',Math.round(performance.now()-begin));
        returnAddress=(raw.readUInt32LE(0) & ~1) >>> 0;
      } else {
        if((lr & 1)===0)return this.failure('LR is not a Thumb return address','StepOutInvalidLr','Halted',Math.round(performance.now()-begin));
        returnAddress=(lr & ~1) >>> 0;
      }
      if(RMLinkTargetChannel.inRange(returnAddress,functionStart,functionEnd)) {
        return this.failure('resolved return address is inside the current function','StepOutReturnInsideFunction','Halted',Math.round(performance.now()-begin));
      }
      const readable=await this.readInstructionBytesRaw(returnAddress);
      const decodeMs=performance.now()-d0;
      if(!readable.ok) {
        return this.failure(
          this.connected?'return address is not readable':readable.message,
          this.connected?'StepOutReturnUnreadable':'NativeOwnerLost',
          this.connected?'Halted':'Disconnected',Math.round(performance.now()-begin),
        );
      }

      let resumedNotified=false;
      const runResult=await this.runToAddressRaw(pcBefore,returnAddress,timeoutMs,()=>{
        if(resumedNotified)return;
        resumedNotified=true;
        try { onStepResumed?.(); } catch {}
      });
      const totalMs=performance.now()-begin;
      const timings:NativeStepTimings={haltMs:0,readPcMs,decodeMs,executeMs:runResult.executeMs,waitMs:runResult.waitMs,cleanupMs:runResult.cleanupMs,totalMs};
      if(!runResult.ok) {
        const failureData:NativeStepOutDiagnostics|undefined=runResult.recoveredHalt && runResult.pcAfter!==undefined
          ? {
              pcBefore,pcAfter:runResult.pcAfter,lr,sp,returnAddress,
              classification:isExceptionReturn?'exceptionReturnBreakpoint':'returnBreakpoint',
              instructions:0,cleanupOk:runResult.cleanupOk,stopReason:'RecoveryHalt',timings,
            }
          : undefined;
        return this.failure(
          runResult.message || 'RMLink step-out execution failed',
          runResult.errorCode || 'CmsisDapSourceStepFailed',
          runResult.targetState,Math.round(totalMs),failureData,
        );
      }
      const classification:NativeStepOutDiagnostics['classification']=runResult.stopReason==='Breakpoint'
        ? 'userBreakpoint'
        : isExceptionReturn
          ? 'exceptionReturnBreakpoint'
          : runResult.sharedUserSlot
            ? 'existingReturnBreakpoint'
            : 'returnBreakpoint';
      return this.success({
        pcBefore,pcAfter:runResult.pcAfter!,lr,sp,returnAddress,
        classification,instructions:0,cleanupOk:true,stopReason:runResult.stopReason,timings,
      },'Halted',Math.round(totalMs));
    });
  }
  async disconnect() { await this.dispose();return this.success({}); }
  async dispose() {
    this.connected=false;
    await this.stopCaptureStream();
    await this.client.close().catch(()=>{});this.connected=false;this.scheduler.dispose();
    this.breakpoints.clear();
    this.listeners.clear();this.rttData.clear();
    this.rttMemoryEngine.stop();this.rttControlBlockAddress=undefined;this.rttMemoryOnly=false;
    this.streamLostListeners.clear();
    this.activeCaptures.clear();
  }
  getPerformanceDiagnostics() { return {transport:'rmlink-service',boardSubscriptions:true,rttCacheDroppedBytes:this.rttCacheDropped}; }
  getSchedulerSnapshot() { return {...this.scheduler.snapshot()}; }
}
