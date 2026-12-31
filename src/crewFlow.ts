import type { Project } from './project';
import type { CrewRole } from './directorRuntime';

export type AgentRole = CrewRole | 'Director';
export type RunIdentity = { runId: string; projectId: string; revision: number };
export type TaskEnvelope = RunIdentity & {
  taskId: string; sequence: number; total: number; role: AgentRole;
  dependsOnTaskId: string | null; previousProposalId: string | null;
};
export type TaskReceipt = { task: TaskEnvelope; proposalId: string; stopAfterTask: boolean };
export type StopReceipt = { run: RunIdentity; accepted: boolean; inFlight: boolean };
export type NativeCrewEvent={task:TaskEnvelope;phase:'admitted'|'result-ready'|'failed';ordinal:number};
export type FlowKind = 'native-admitted' | 'native-result-ready' | 'native-failed' | 'queued' | 'dispatch' | 'acknowledged' | 'handoff' | 'stop-requested' | 'stop-acknowledged' | 'failed' | 'cancelled' | 'completed';
export type FlowEvent = RunIdentity & {
  sequence: number; kind: FlowKind; taskId: string | null; role: AgentRole | null;
  dependency: string | null; at: number;
};
const kinds: FlowKind[] = ['native-admitted','native-result-ready','native-failed','queued','dispatch','acknowledged','handoff','stop-requested','stop-acknowledged','failed','cancelled','completed'];
const roles: AgentRole[] = ['Director','Picture editor','Sound & color','Continuity editor'];
const utf8 = new TextEncoder();
const MAX_EVENTS = 32;
const eventKey = (project: string) => 'studiocut.crew.flow.' + project;
const uuid = (s: unknown): s is string => typeof s === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(s);
const sameRun = (a: RunIdentity | null | undefined, b: RunIdentity | null | undefined) =>
  !!a && !!b && a.runId === b.runId && a.projectId === b.projectId && a.revision === b.revision;
function sameTask(a: TaskEnvelope,b: TaskEnvelope) {
  return a && sameRun(a,b) && a.taskId===b.taskId && a.sequence===b.sequence && a.total===b.total &&
    a.role===b.role && a.dependsOnTaskId===b.dependsOnTaskId && a.previousProposalId===b.previousProposalId;
}

/** Bounded evidence only. Replay never re-executes a provider request. */
export function readFlow(project: Project): FlowEvent[] {
  try {
    const raw=localStorage.getItem(eventKey(project.id));
    if (!raw || utf8.encode(raw).length>24_000) return [];
    const rows=JSON.parse(raw) as FlowEvent[];
    if (!Array.isArray(rows) || !rows.length || rows.length>MAX_EVENTS) return [];
    const first=rows[0];
    if (!uuid(first?.runId) || first.projectId!==project.id || first.revision!==project.revision ||
      first.kind!=='queued' || first.sequence!==1) return [];
    const keys=['runId','projectId','revision','sequence','kind','taskId','role','dependency','at'];
    if (rows.some((r,i)=> !r || Object.keys(r).length!==keys.length || !Object.keys(r).every(k=>keys.includes(k)) ||
      !sameRun(first,r) || r.sequence!==i+1 || !kinds.includes(r.kind) ||
      (r.role!==null && !roles.includes(r.role)) || (r.taskId!==null && !uuid(r.taskId)) ||
      (r.dependency!==null && !uuid(r.dependency)) || !Number.isSafeInteger(r.at) || r.at<0)) return [];
    if(!validReplay(rows)) return [];
    return rows;
  } catch { return []; }
}

function validReplay(rows:FlowEvent[]):boolean {
  const first=rows[0];
  if(first.taskId!==null||first.role!==null||first.dependency!==null) return false;
  let pending:FlowEvent|null=null,last:FlowEvent|null=null,acked=false,stopped=false,stopAck=false,terminal=false;
  let nativePhase=0;
  const used=new Set<string>();
  const same=(r:FlowEvent,p:FlowEvent|null)=>!!p&&r.taskId===p.taskId&&r.role===p.role&&r.dependency===p.dependency;
  for(const r of rows.slice(1)){
    if(terminal||r.kind==='queued')return false;
    switch(r.kind){
      case 'dispatch': {
        const expected=last?last.role==='Picture editor'?'Sound & color':last.role==='Sound & color'?'Continuity editor':null:r.role;
        if(stopped||pending||!r.taskId||used.has(r.taskId)||!r.role||r.role!==expected||
          (!last&&!['Director','Picture editor'].includes(r.role))||r.dependency!==(last?.taskId??null))return false;
        used.add(r.taskId);pending=r;acked=false;nativePhase=0;break;
      }
      case 'native-admitted': if(!same(r,pending)||nativePhase!==0||acked)return false;nativePhase=1;break;
      case 'native-result-ready': case 'native-failed': if(!same(r,pending)||nativePhase===2||acked)return false;nativePhase=2;break;
      case 'acknowledged': if(!same(r,pending)||acked)return false;acked=true;break;
      case 'handoff': if(!same(r,pending)||!acked)return false;last=pending;pending=null;break;
      case 'stop-requested': if(stopped)return false;stopped=true;break;
      case 'stop-acknowledged': if(!stopped||stopAck)return false;stopAck=true;break;
      case 'completed': if(pending||stopped||!last||!['Director','Continuity editor'].includes(last.role??''))return false;terminal=true;break;
      case 'cancelled': case 'failed': terminal=true;break;
    }
  }
  return true;
}
function writeFlow(id:string, rows:FlowEvent[]) {
  try { localStorage.setItem(eventKey(id),JSON.stringify(rows)); } catch { /* in-session history remains */ }
}

export class CrewFlow {
  readonly run:RunIdentity;
  private rows:FlowEvent[]=[];
  private pending:TaskEnvelope|null=null;
  private last:TaskReceipt|null=null;
  private stopRequested=false;
  private terminal=false;
  private lastNativeOrdinal=0;
  constructor(project:Pick<Project,'id'|'revision'>, private readonly workflow:AgentRole[],
    private readonly notify:(events:FlowEvent[])=>void, private readonly now=()=>Date.now()) {
    if (!(workflow.length===1&&workflow[0]==='Director') &&
      !(JSON.stringify(workflow)===JSON.stringify(roles.slice(1)))) throw new Error('Unsupported crew route');
    this.run={runId:crypto.randomUUID(),projectId:project.id,revision:project.revision};
    this.append('queued');
  }
  private append(kind:FlowKind,task:TaskEnvelope|null=this.pending) {
    if(this.rows.length>=MAX_EVENTS) throw new Error('Crew event budget exhausted');
    const row:FlowEvent={...this.run,sequence:this.rows.length+1,kind,
      taskId:task?.taskId??null,role:task?.role??null,dependency:task?.dependsOnTaskId??null,at:this.now()};
    this.rows=[...this.rows,row];
    this.notify(this.rows.slice());
    writeFlow(this.run.projectId,this.rows);
  }
  dispatch(project:Pick<Project,'id'|'revision'>,previousProposalId:string|null):TaskEnvelope {
    const sequence=(this.last?.task.sequence??0)+1;
    if(this.terminal||this.stopRequested||this.pending||project.id!==this.run.projectId||project.revision!==this.run.revision||
      sequence>this.workflow.length|| (this.last&&previousProposalId!==this.last.proposalId))
      throw new Error('Crew dispatch refused: stopped, stale or dependency not acknowledged.');
    const task:TaskEnvelope={...this.run,taskId:crypto.randomUUID(),sequence,total:this.workflow.length,
      role:this.workflow[sequence-1],dependsOnTaskId:this.last?.task.taskId??null,previousProposalId};
    this.pending=task;
    this.append('dispatch',task);
    return task;
  }
  /** A real per-request Tauri Channel push. Ignore stale, reordered or duplicate
   * payloads; result-ready alone never authorizes the next dispatch. */
  observeNative(event:NativeCrewEvent) {
    if(this.terminal||!this.pending||!event||!sameTask(event.task,this.pending)||
      !['admitted','result-ready','failed'].includes(event.phase)||
      event.ordinal!==this.pending.sequence*2-(event.phase==='admitted'?1:0)||
      event.ordinal<=this.lastNativeOrdinal)return;
    this.lastNativeOrdinal=event.ordinal;
    this.append(event.phase==='admitted'?'native-admitted':event.phase==='result-ready'?'native-result-ready':'native-failed',this.pending);
  }
  acknowledge(receipt:TaskReceipt|undefined,proposalId:string,current:Pick<Project,'id'|'revision'>) {
    if(this.terminal||!this.pending||!receipt||!sameTask(receipt.task,this.pending)||
      typeof receipt.stopAfterTask!=='boolean'||!proposalId||receipt.proposalId!==proposalId||
      current.id!==this.run.projectId||current.revision!==this.run.revision)
      throw new Error('Native crew acknowledgement missing, stale or mismatched.');
    this.append('acknowledged',this.pending); // after native and local EDL validation
    this.last=receipt;this.pending=null;
    if(receipt.stopAfterTask) this.stopRequested=true;
    this.append('handoff',receipt.task);
  }
  requestStop() {
    if(this.terminal||this.stopRequested)return false;
    this.stopRequested=true;this.append('stop-requested');return true;
  }
  acknowledgeStop(receipt:StopReceipt|undefined) {
    if(this.terminal||!this.stopRequested||!receipt||!sameRun(receipt.run,this.run)||
      typeof receipt.accepted!=='boolean'||typeof receipt.inFlight!=='boolean')
      return;
    if(receipt.accepted&&!this.rows.some(r=>r.kind==='stop-acknowledged')) this.append('stop-acknowledged');
  }
  finish(success:boolean) {
    if(this.terminal)return;
    const complete=success&&!this.pending&&!this.stopRequested&&this.last?.task.sequence===this.workflow.length;
    this.append(this.stopRequested?'cancelled':complete?'completed':'failed');
    this.terminal=true;this.pending=null;
  }
}

export const builtInRoleInstructions:Record<AgentRole,string>={
  Director:'Plan a coherent edit using only supplied media and supported operations.',
  'Picture editor':'Build a coherent cut with the requested pacing. Preserve production sound, intentional pauses, locked tracks and continuity.',
  'Sound & color':'Refine the preceding edit with motivated sound ducking, colour and caption work only where supported. Preserve the approved creative direction.',
  'Continuity editor':'Check source handles, continuity, sync, ordering and references. Remove speculative changes and fix conflicts.',
};
export type Guidance={project:string;roles:Partial<Record<AgentRole,string>>};
export const emptyGuidance=():Guidance=>({project:'',roles:{}});
const guidanceKey=(id:string)=>'studiocut.crew.guidance.'+id;
export function validateGuidance(text:string) {
  if(typeof text!=='string'||utf8.encode(text).length>600||/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/.test(text))
    throw new Error('Custom guidance must be at most 600 UTF-8 bytes, without control characters.');
  return text.trim();
}
export function readGuidance(id:string):Guidance {
  try {
    const v=JSON.parse(localStorage.getItem(guidanceKey(id))??'null');
    if(!v||!v.roles||typeof v.roles!=='object')return emptyGuidance();
    const result:Guidance={project:validateGuidance(v.project),roles:{}};
    for(const role of roles)if(typeof v.roles[role]==='string')result.roles[role]=validateGuidance(v.roles[role]);
    return result;
  }catch{return emptyGuidance();}
}
export function writeGuidance(id:string,guidance:Guidance) {
  try {
    validateGuidance(guidance.project);
    for(const value of Object.values(guidance.roles))validateGuidance(value);
    localStorage.setItem(guidanceKey(id),JSON.stringify(guidance));return true;
  }catch{return false;}
}
export function guidanceFor(role:AgentRole,guidance:Guidance,session:string,enabled:boolean) {
  const base={role, builtIn:builtInRoleInstructions[role]};
  if(!enabled)return base;
  return {...base,project:validateGuidance(guidance.project),roleCustom:validateGuidance(guidance.roles[role]??''),session:validateGuidance(session)};
}
