import {data,services,clock,ids} from '@xudian/sdk';
import {canonical,day,add,weekday,minute,integer,slots,rule,range,expand,availability,arrange,taskCandidate,intervalsOverlap,creationDraft,arrangeCreation,taskLocation} from './engine.js';
import {captureUndoOccupancy,validateUndoOccupancy} from './undo.js';
export {render} from './ui.js';
import {cancelledTaskIds, requireActiveTask, taskState, taskSetCancelled} from './cancellation.js';
export {taskState, taskSetCancelled};
const taskRef=id=>({moduleId:'app.tasks',serviceId:id,majorVersion:1});
const task=(id,input)=>services.query(taskRef(id),input);
const prepare=(id,input)=>services.prepare(taskRef(id),input);
const write=(collection,value)=>({collection,id:value.id,value});
const result=(writes,value)=>({writes,events:writes.length?[{type:'planner.changed'}]:[],result:value});
export async function taskContent({id}){const value=await data.get('taskContent',id);return {id,location:value?.location||null};}
async function contentDelta(id,location){const beforeContent=await data.get('taskContent',id),afterContent=location?{id,location}:null;return canonical(beforeContent)===canonical(afterContent)?null:{beforeContent,afterContent};}
async function nextTaskRevision(before){const now=await clock.now();return new Date(Math.max(Date.parse(now),Date.parse(before.updatedAt)+1)).toISOString();}
async function relatedOccurrences(taskIds){return data.query('occurrences',{filter:{any:taskIds.map(id=>({field:'taskId',op:'eq',value:id}))},limit:10000});}
async function all(collection){const rows=await data.query(collection,{limit:10000});if(rows.length===10000)throw Error('规划数据过多，请归档历史后重试');return rows;}
export async function rulesList(){return all('rules');}
export async function rulesSave({rules}){if(!Array.isArray(rules)||!rules.length||rules.length>200)throw Error('每次填写1至200项规则');const writes=[],out=[],today=await clock.today(),seen=new Set();for(const input of rules){const id=input.id||await ids.new();if(seen.has(id))throw Error('重复规则');seen.add(id);const old=await data.get('rules',id),effectiveOn=day(input.effectiveOn||today);if(effectiveOn!==today)throw Error('规则修改从今天生效，不能改写历史或预设未来版本');if(old&&input.expectedVersion!==old.versions.length)throw Error('规则已变更，请重新读取');const clean={...input,id};delete clean.expectedVersion;delete clean.effectiveOn;const v=rule(clean);await clock.today(v.timezone);const versions=old?.versions||[];if(versions.length&&effectiveOn<versions[versions.length-1].effectiveOn)throw Error('生效日期不能早于上一版本');versions.push({...v,version:versions.length+1,effectiveOn});writes.push(write('rules',{id,versions}));out.push(id);}return result(writes,{ids:out});}
export async function availabilityGet(){return (await data.get('settings','availability'))||availability({id:'availability'});}
export async function availabilitySave({availability:input}){const value=availability({...input,id:'availability'});await clock.today(value.timezone);return result([write('settings',value)],value);}
async function taskRows(includeProjectName=false, filter){
  const rows=[];
  for(let offset=0;;offset+=1000){
    const page=await task('task.list',{view:'raw',offset,limit:1000,...(includeProjectName?{includeProjectName:true}:{}),...(filter?{filter}:{})});
    rows.push(...page);
    if(page.length<1000)return rows;
    if(rows.length>=20000)throw Error('任务过多，请缩小数据集');
  }
}
async function matchingRecords(collection,filter){
  const rows=[];
  for(let offset=0;;offset+=1000){
    const page=await data.query(collection,{filter,offset,limit:1000});
    rows.push(...page);
    if(page.length<1000)return rows;
  }
}
async function byIds(ids,field,read){
  const rows=[];
  for(let offset=0;offset<ids.length;offset+=100){
    rows.push(...await read({field,op:'in',value:ids.slice(offset,offset+100)}));
  }
  return rows;
}
async function boardInputs(r,window){
  // UTC timestamps in older records can omit fractional seconds. Use whole
  // second bounds and apply the exact overlap test before displaying a block.
  const tasks=await taskRows(true,{all:[
    {field:'deletedAt',op:'isNull'},{field:'archivedAt',op:'isNull'},
    {any:[
      {all:[{field:'plannedStartAt',op:'isNull'},{field:'completedAt',op:'isNull'},
        {any:[{field:'projectId',op:'isNull'},{field:'projectQueued',op:'eq',value:true}]}]},
      {all:[{field:'plannedStartAt',op:'lt',value:window.endAt.slice(0,19)},
        {field:'plannedEndAt',op:'gt',value:window.startAt.slice(0,19)}]},
    ]},
  ]});
  // Rule history includes interval anchors. A saved standalone instance
  // outside the window can still prevent a waiting task appearing twice.
  const records=await matchingRecords('occurrences',{any:[
    {field:'ruleId',op:'notNull'},
    {all:[{field:'startDate',op:'lte',value:r.endDate},{field:'endDate',op:'gte',value:r.startDate}]},
  ]});
  const attached=new Set(records.map(o=>o.taskId));
  const waiting=tasks.filter(t=>!t.plannedStartAt&&!attached.has(t.id)).map(t=>t.id);
  records.push(...await byIds(waiting,'taskId',filter=>matchingRecords('occurrences',filter)));
  const known=new Set(tasks.map(t=>t.id));
  const missing=[...attached].filter(id=>id&&!known.has(id));
  tasks.push(...await byIds(missing,'id',filter=>taskRows(true,filter)));
  return {tasks,records};
}
function availableToPlan(task){
  return !task?.projectId || task.projectQueued || task.plannedStartAt;
}
async function state(input,forBoard=false){
  const a=await availabilityGet(),today=await clock.today(a.timezone),r=range(input,today);
  const rules=await rulesList();
  const window=forBoard?{startAt:await instant(r.startDate,'00:00',a.timezone),endAt:await instant(add(r.endDate,1),'00:00',a.timezone)}:null;
  const {records,tasks}=forBoard?await boardInputs(r,window):{records:await all('occurrences'),tasks:await taskRows()};
  const cancelled=await cancelledTaskIds(),attached=new Set(records.map(o=>o.taskId));
  const candidates=expand(rules,records,tasks,r,today).filter(c=>availableToPlan(c.task));
  for(const t of tasks)if(!attached.has(t.id)&&!t.deletedAt&&!t.archivedAt&&!t.completedAt&&availableToPlan(t))candidates.push(taskCandidate(t,a,r));
  for(const c of candidates){
    if(cancelled.has(c.taskId))c.status='cancelled';
    else if(c.task?.projectQueued&&!c.task.plannedStartAt&&c.status==='confirmed')c.status='pending';
  }
  return {a,today,r,rules,records,tasks,candidates,cancelled,window};
}
export async function candidatesList(input={}){const s=await state(input),b=await busyState(s),conflicts=[...b.conflicts];for(const c of s.candidates){if(c.status==='cancelled')continue;if(c.recalibrationConflict)conflicts.push(c.title+'：完成日期变化，需重新确认安排');if(c.task?.plannedStartAt&&!c.task.completedAt){const start=await clock.toLocal({utc:c.task.plannedStartAt,zone:s.a.timezone}),end=await clock.toLocal({utc:c.task.plannedEndAt,zone:s.a.timezone});if(b.blocks.some(x=>x.date===start.date&&x.id!==c.taskId&&x.id!==undefined&&minute(start.time)<x.end+s.a.bufferMinutes&&minute(end.time)+s.a.bufferMinutes>x.start))conflicts.push(c.title+'：已确认时段与当前占用冲突，请重新生成建议');}}return {conflicts,warnings:b.warnings,candidates:s.candidates,existingTasks:s.tasks.filter(t=>availableToPlan(t)&&!s.cancelled.has(t.id)&&!t.completedAt&&!t.deletedAt&&!t.archivedAt&&!s.records.some(o=>o.taskId===t.id)),range:s.r};}
export async function occurrenceUpdate(input){const old=input.id?await data.get('occurrences',input.id):null;let value;
 if(input.taskId){const t=await task('task.get',{id:input.taskId});if(!t||t.deletedAt||t.completedAt)throw Error('任务不可加入规划');if((await data.query('occurrences',{filter:{field:'taskId',op:'eq',value:t.id},limit:1})).length)throw Error('任务已在规划中');const w=input.window||{},a=await availabilityGet();value={id:'task:'+t.id,taskId:t.id,ruleId:null,kind:'once',title:t.title,optional:false,status:'pending',weekdays:[1,2,3,4,5,6,7],timezone:a.timezone,priority:t.priority||0,estimatedMinutes:t.estimatedMinutes||a.defaultMinutes,...w};}
 else{if(!old){if(!input.candidate)throw Error('实例不存在');const r=range({startDate:input.candidate.startDate,days:28},await clock.today());const current=(await state(r)).candidates.find(c=>c.id===input.id);if(!current)throw Error('候选已变化，请刷新');value={...current};delete value.task;}else value={...old};const changes=input.changes||{};if(value.taskId&&changes.status==='cancelled'){if(Object.keys(changes).length!==1)throw Error('取消任务请单独操作');return taskSetCancelled({id:value.taskId,cancelled:true});}if(value.taskId&&value.status==='confirmed'&&Object.keys(changes).some(k=>!['locked','status'].includes(k)))throw Error('已确认安排请在建议预览中调整并再次确认');for(const k of Object.keys(changes))if(!['locked','status','startDate','endDate','times','estimatedMinutes','priority'].includes(k))throw Error('不支持的实例修改');if(changes.status&&!['pending','skipped','cancelled'].includes(changes.status))throw Error('状态无效');if(value.taskId&&changes.status&&changes.status!=='pending'){const current=await task('task.get',{id:value.taskId});if(current?.completedAt)throw Error('请先撤销完成记录');if(current?.locked)throw Error('固定时间任务需先解除固定');if(current){if(value.createdByPlanner)await prepare('task.restore',{id:current.id,expected:current,value:null});else await prepare('task.updateFields',{id:current.id,expectedUpdatedAt:current.updatedAt,changes:{plannedDate:null}});}value.previousTaskId=value.taskId;value.taskId=null;delete value.task;}if(value.taskId&&changes.locked!==undefined){const current=await task('task.get',{id:value.taskId});if(current)await prepare('task.updateFields',{id:current.id,expectedValues:current,changes:{locked:changes.locked}});}value={...value,...changes};}
 day(value.startDate);day(value.endDate);if(value.startDate>value.endDate)throw Error('日期窗口无效');value.times=slots(value.times);integer(value.estimatedMinutes,1,1439,'耗时');integer(value.priority,0,3,'优先级');if(value.locked!==undefined&&typeof value.locked!=='boolean')throw Error('锁定需为开关');return result([write('occurrences',value)],value);}
async function instant(date,time,zone){const r=await clock.toUtc({date,time,zone});if(r.status!=='unique')throw Error(`${date} ${time} 在 ${zone} 为${r.status==='ambiguous'?'歧义':'不存在'}时刻，请修改时段`);return r.instants[0];}
async function busyState(s,{includeBlocks=true,taskSnapshot}={}){let tasks=taskSnapshot;if(!tasks){const startAt=await instant(add(s.r.startDate,-1),'00:00',s.a.timezone),endAt=await instant(add(s.r.endDate,2),'00:00',s.a.timezone);tasks=await task('task.range',{startAt,endAt});}const warnings=[],conflicts=[];let courseItems=[],courseStatus='absent';const directory=await services.directory();const schedule=directory.some(x=>x.moduleId==='app.schedule');if(schedule){try{
 // Preserve the timezone boundary padding while respecting the timetable's
 // inclusive 30-day query limit. A rolling window plus padding spans 32 days.
 const last=add(s.r.endDate,1);
 for(let first=add(s.r.startDate,-1);first<=last;){const endDate=add(first,29)<last?add(first,29):last;const busy=await services.query({moduleId:'app.schedule',serviceId:'schedule.query.busy',majorVersion:1},{startDate:first,endDate});courseItems.push(...busy.items);first=add(endDate,1);}
 courseItems.sort((a,b)=>a.startAt.localeCompare(b.startAt)||a.id.localeCompare(b.id));courseStatus='included';
 }catch(e){courseItems=[];courseStatus='failed';conflicts.push('课表已接入但读取失败，当前方案不可确认：'+String(e));}}else warnings.push('未计入课程');
 const cancelled=s.cancelled||await cancelledTaskIds(),blocks=[];
 if(includeBlocks){const localNow=await clock.local(s.a.timezone);blocks.push({date:localNow.date,start:0,end:minute(localNow.time)});
  const items=[...tasks.filter(t=>!cancelled.has(t.id)).map(t=>({id:t.id,startAt:t.plannedStartAt,endAt:t.plannedEndAt})),...courseItems.map(x=>({...x,id:'course:'+x.id}))],positions=await localPositions(items,s.a.timezone);
  items.forEach((b,i)=>{const p=positions[i];for(let d=p.startDate;d<=p.endDate;d=add(d,1)){const from=d===p.startDate?p.startMinute:0,to=d===p.endDate?Math.min(1440,p.endMinute+(Date.parse(b.endAt)%60000?1:0)):1440;if(from<to)blocks.push({id:b.id,date:d,start:from,end:to});}});
  for(const b of s.a.busy)blocks.push({id:'manual:'+b.date+':'+b.start,date:b.date,start:minute(b.start),end:minute(b.end)});
 }
 return {tasks,courseItems,courseStatus,blocks,warnings,conflicts,cancelled};}
async function localPositions(items,zone){const positions=[];for(let offset=0;offset<items.length;offset+=128){const chunk=items.slice(offset,offset+128),local=await clock.toLocalMany(chunk.flatMap(b=>[{utc:b.startAt,zone},{utc:b.endAt,zone}]));for(let i=0;i<chunk.length;i++){const start=local[i*2],end=local[i*2+1];positions.push({startDate:start.date,start:start.time,startMinute:minute(start.time),endDate:end.date,end:end.time,endMinute:minute(end.time)});}}return positions;}
export async function planPreview(input={}){const s=await state(input),b=await busyState(s);const selected=input.selectedIds;if(selected&&(!Array.isArray(selected)||selected.length>200||new Set(selected).size!==selected.length))throw Error('每批最多选择200项');let candidates=s.candidates.filter(c=>(selected?['pending','overdue','confirmed'].includes(c.status)&&selected.includes(c.id):['pending','overdue'].includes(c.status)&&!c.requiresSelection));if(selected&&selected.some(id=>!candidates.some(c=>c.id===id)))throw Error('所选实例状态已变化，请刷新');const overrides=input.overrides||{};for(const o of Object.values(overrides)){day(o.date);if(minute(o.start)>=minute(o.end))throw Error('建议时段不能跨午夜');if(o.priority!==undefined)integer(o.priority,0,3,'优先级');if(o.locked!==undefined&&typeof o.locked!=='boolean')throw Error('锁定需为开关');if(Object.keys(o).some(k=>!['date','start','end','priority','locked'].includes(k)))throw Error('不支持的建议修改');}if(Object.keys(overrides).some(k=>!candidates.some(c=>c.id===k)))throw Error('修改项不在本批次');
 for(const c of candidates){if(overrides[c.id])c.estimatedMinutes=minute(overrides[c.id].end)-minute(overrides[c.id].start);c.previousScheduledDate=c.previousId?s.candidates.find(x=>x.id===c.previousId)?.task?.plannedDate:null;c.reservedDates=(!c.ruleId||c.kind!=='weekly'&&!c.optional)?[]:s.candidates.filter(x=>x.id!==c.id&&x.ruleId===c.ruleId&&(c.kind!=='weekly'||x.week===c.week)&&x.task&&(x.status==='completed'||!candidates.some(y=>y.id===x.id))&&x.status!=='cancelled').map(x=>x.task.actualCompletedOn||x.task.plannedDate).filter(Boolean);if(c.task?.plannedStartAt){const localStart=await clock.toLocal({utc:c.task.plannedStartAt,zone:s.a.timezone}),localEnd=await clock.toLocal({utc:c.task.plannedEndAt,zone:s.a.timezone});if(localStart.date!==localEnd.date)throw Error('已确认任务在当前时区跨午夜，请调整');c.localDate=localStart.date;c.localStart=localStart.time;c.localEnd=localEnd.time;}if(c.timezone!==s.a.timezone)throw Error('规则时区与规划时区不同，请先统一时区');}
 const editableIds=new Set(candidates.filter(c=>!c.locked).map(c=>c.taskId).filter(Boolean));const blocks=b.blocks.filter(x=>!editableIds.has(x.id));const planned=arrange(candidates,s.a,s.r,blocks,overrides);for(const c of planned.assigned){try{c.plannedStartAt=await instant(c.date,c.start,s.a.timezone);c.plannedEndAt=await instant(c.date,c.end,s.a.timezone);c.plannedTimezone=s.a.timezone;const deadline=c.task?await deadlineFor(c.task,s.a.timezone):null;if(deadline&&Date.parse(c.plannedEndAt)>Date.parse(deadline))b.conflicts.push(c.title+'：建议超出当前截止时刻，请调整或使用手动安排确认');}catch(e){b.conflicts.push(String(e));}}
 for(const c of planned.assigned)if(c.recalibrationConflict)b.warnings.push(`${c.title}：完成日期变化，原窗口 ${c.previousWindow.startDate}—${c.previousWindow.endDate}，新窗口 ${c.startDate}—${c.endDate}；确认后更新安排`);b.warnings.push(...await pastTimeWarnings(planned.assigned));
 if(!Object.keys(s.a.weekly).length&&!Object.keys(s.a.exceptions).length)b.warnings.push('请先设置每周可用时段；未配置日期不会视为空闲');
 const basis=canonical({cancelled:[...s.cancelled],a:s.a,rules:s.rules,records:s.records,tasks:s.tasks,courseItems:b.courseItems,courseStatus:b.courseStatus,today:s.today});return {...planned,conflicts:b.conflicts,warnings:b.warnings,confirmable:b.conflicts.length===0,basis,input:{startDate:s.r.startDate,days:s.r.days,...(selected?{selectedIds:selected}:{}),overrides},schemaVersion:1};}
export async function operationList(){return (await batchList()).map(b=>({id:b.id,kind:b.kind||'plan',createdAt:b.createdAt,undone:b.undone,changeCount:b.changes.length}));}
export async function batchList(){const limit=(await data.contract('journal')).settings.retainedRecords;return (await all('batches')).sort((a,b)=>(b.sequence||0)-(a.sequence||0)||b.createdAt.localeCompare(a.createdAt)||b.id.localeCompare(a.id)).slice(0,limit);}
function planRequest(preview){return canonical({input:preview?.input,assigned:preview?.assigned?.map(c=>Object.fromEntries(['id','taskId','title','date','start','end','estimatedMinutes','priority','locked','plannedStartAt','plannedEndAt','plannedTimezone'].filter(k=>c[k]!==undefined).map(k=>[k,c[k]]))),unassigned:preview?.unassigned?.map(c=>({id:c.id,reason:c.reason}))});}
function operationRequest(preview,allowOverdue){const input={...preview?.input};delete input.expectedTasks;return canonical({input,changes:preview?.changes?.map(c=>({taskId:c.taskId,fields:c.fields})),allowOverdue});}
function oldRequest(batch){if(!batch.request)return null;const parsed=JSON.parse(batch.request);if(parsed.assigned)return planRequest(parsed);if(parsed.changes){const input={...parsed.input};delete input.expectedTasks;return canonical({...parsed,input});}return batch.request;}
async function alreadyApplied(key,request,kind){const receipt=await data.get('receipts',key);if(receipt){if(receipt.kind!==kind||receipt.request!==request)throw Error('操作键已用于其他操作');return result([],{id:key,alreadyApplied:true});}const old=await data.get('batches',key);if(!old)return null;if((old.kind&&old.kind!==kind)||oldRequest(old)!==request)throw Error('操作键已用于其他操作');return result([write('receipts',{id:key,kind,request,createdAt:old.createdAt})],{id:key,alreadyApplied:true});}
async function historyWrites(batch){const limit=(await data.contract('journal')).settings.retainedRecords;const prior=(await all('batches')).filter(b=>b.id!==batch.id).sort((a,b)=>(b.sequence||0)-(a.sequence||0)||b.createdAt.localeCompare(a.createdAt)||b.id.localeCompare(a.id));batch.sequence=Math.max(0,...prior.map(b=>b.sequence||0))+1;const receipts=[];for(const b of [batch,...prior.slice(limit-1)])if(b.request)receipts.push(write('receipts',{id:b.id,kind:b.kind||'plan',request:oldRequest(b),createdAt:b.createdAt}));return [write('batches',batch),...receipts,...prior.slice(limit-1).map(b=>({collection:'batches',id:b.id,value:null}))];}
export async function batchApply({batchKey,preview}){if(typeof batchKey!=='string'||!batchKey||batchKey.length>200)throw Error('缺少批次键');const request=planRequest(preview),previous=await alreadyApplied(batchKey,request,'plan');if(previous)return previous;if(preview?.schemaVersion!==1)throw Error('方案版本无效');const fresh=await planPreview(preview.input);if(fresh.basis!==preview.basis||canonical(fresh.assigned)!==canonical(preview.assigned)||canonical(fresh.unassigned)!==canonical(preview.unassigned))throw Error('预览依据已变化，请重新生成');if(!fresh.confirmable||!fresh.assigned.length)throw Error('当前方案不可确认');const writes=[],changes=[];for(const c of fresh.assigned){const before=c.taskId?await task('task.get',{id:c.taskId}):null;const fields={plannedStartAt:c.plannedStartAt,plannedEndAt:c.plannedEndAt,plannedTimezone:c.plannedTimezone,estimatedMinutes:c.estimatedMinutes,priority:c.priority,locked:!!c.locked,executionExpiresOn:['daily','weekly'].includes(c.kind)||c.optional?c.endDate:null};let after;if(before){await prepare('task.updateFields',{id:before.id,expectedUpdatedAt:before.updatedAt,changes:fields});after=await task('task.get',{id:before.id});}else{const created=await prepare('task.create',{title:c.title,...fields});after=await task('task.get',{id:created.id});}const oldOccurrence=await data.get('occurrences',c.id),occurrence={...c,taskId:after.id,status:'confirmed',createdByPlanner:!!c.createdByPlanner||!before};for(const k of ['task','localStart','localEnd','plannedStartAt','plannedEndAt','plannedTimezone'])delete occurrence[k];const standalone=!c.ruleId&&c.planningEndDate&&!oldOccurrence;if(!standalone)writes.push(write('occurrences',occurrence));changes.push({taskId:after.id,before,after,...(standalone?{}:{occurrenceId:c.id,beforeOccurrence:oldOccurrence,afterOccurrence:occurrence})});}
 const batch={id:batchKey,createdAt:await clock.now(),request,changes,undone:false};writes.push(...await historyWrites(batch));return result(writes,{id:batchKey,applied:changes.length,unassigned:fresh.unassigned.length});}
export async function batchUndo({id}){const batch=await data.get('batches',id);if(!batch)throw Error('批次不存在');if(batch.undone)return result([],{id,alreadyUndone:true});for(const c of batch.changes){if(canonical(await task('task.get',{id:c.taskId}))!==canonical(c.after)||(c.occurrenceId&&canonical(await data.get('occurrences',c.occurrenceId))!==canonical(c.afterOccurrence))||('afterContent' in c&&canonical(await data.get('taskContent',c.taskId))!==canonical(c.afterContent)))throw Error('撤销已停止：任务或实例已被后续修改或完成');}for(const c of batch.seriesChanges||[])if(canonical(await data.get('series',c.id))!==canonical(c.after))throw Error('持续规划已变更，不能撤销旧批次');for(const c of batch.taskStateChanges||[])if(canonical(await data.get('taskStates',c.id))!==canonical(c.after))throw Error('取消状态已被后续修改，不能撤销旧批次');await validateUndoOccupancy(batch,await availabilityGet());const writes=[...(batch.seriesChanges||[]).map(c=>({collection:'series',id:c.id,value:c.before})),...(batch.taskStateChanges||[]).map(c=>({collection:'taskStates',id:c.id,value:c.before}))];for(const c of batch.changes){await prepare('task.restore',{id:c.taskId,expected:c.after,value:c.before});if(c.occurrenceId)writes.push({collection:'occurrences',id:c.occurrenceId,value:c.beforeOccurrence});if('beforeContent' in c)writes.push({collection:'taskContent',id:c.taskId,value:c.beforeContent});}writes.push(write('batches',{...batch,undone:true,undoneAt:await clock.now()}));return result(writes,{id,restored:batch.changes.length});}

// Board display has no effect on availability, deadlines, or operation validation.
const boardFields=['id','title','priority','dueDate','dueAt','dueTimezone','plannedDate','plannedStartAt','plannedEndAt','plannedTimezone','estimatedMinutes','locked','updatedAt','completedAt','actualCompletedOn','completedTimezone'];
function revisionToken(t){return 'v1:'+canonical(boardFields.map(k=>t[k]??null));}
function boardTask(t){return {...Object.fromEntries(boardFields.filter(k=>t[k]!==undefined).map(k=>[k,t[k]])),revisionToken:revisionToken(t)};}
export async function boardGet(input={}){
 const candidateOffset=integer(input.candidateOffset??0,0,Number.MAX_SAFE_INTEGER,'候选偏移'),candidateLimit=integer(input.candidateLimit??100,1,200,'候选页大小'),onlyDeadline=input.onlyDeadline??false;if(typeof onlyDeadline!=='boolean')throw Error('仅有截止需为开关');
 const s=await state({days:5,...input},true),window=s.window;
 const b=await busyState(s,{includeBlocks:false,taskSnapshot:s.tasks});
 const scheduledTasks=b.tasks.filter(t=>!t.deletedAt&&!t.archivedAt&&t.plannedStartAt&&t.plannedEndAt&&intervalsOverlap({startAt:t.plannedStartAt,endAt:t.plannedEndAt},window));
 const pending=s.candidates.filter(c=>!c.task?.plannedStartAt&&['pending','overdue'].includes(c.status)&&(!onlyDeadline||!!c.task?.dueDate)).sort((a,b)=>Number(!a.task?.dueDate)-Number(!b.task?.dueDate)||(a.task?.dueDate||'').localeCompare(b.task?.dueDate||'')||a.id.localeCompare(b.id)),candidateTotal=pending.length;
 const selected=pending.slice(candidateOffset,candidateOffset+candidateLimit);
 const visibleIds=new Set([...scheduledTasks.map(t=>t.id),...selected.map(c=>c.taskId).filter(Boolean)]);
 const content=new Map((await byIds([...visibleIds],'id',filter=>data.query('taskContent',{filter,limit:100}))).map(c=>[c.id,c]));
 const visibleTask=t=>({...boardTask(t),...(t.projectId?{projectId:t.projectId,folderId:t.folderId||null,projectName:t.projectName}:{}),...(content.get(t.id)?.location?{location:content.get(t.id).location}:{})});
 const items=[...scheduledTasks.map(t=>({...visibleTask(t),taskId:t.id,cancelled:s.cancelled.has(t.id),startAt:t.plannedStartAt,endAt:t.plannedEndAt,readOnly:false,sourceLabel:'任务'})),...b.courseItems.map(c=>({...c,id:'course:'+c.id,sourceId:c.id,title:c.title||c.courseName||c.name||'课程',readOnly:true,sourceLabel:'课程'}))].filter(t=>intervalsOverlap(t,window));
 const positions=await localPositions(items,s.a.timezone),scheduled=[],busy=[];
 items.forEach((t,i)=>(t.readOnly?busy:scheduled).push({...t,...positions[i]}));
 s.a.busy.forEach((b,i)=>{if(b.date>=s.r.startDate&&b.date<=s.r.endDate)busy.push({id:'manual:'+b.date+':'+b.start+':'+i,sourceId:i,title:b.title||'忙碌时段',readOnly:true,sourceLabel:'忙碌时段',locked:true,startDate:b.date,start:b.start,startMinute:minute(b.start),endDate:b.date,end:b.end,endMinute:minute(b.end)});});
 const candidates=selected.map(c=>{const clean={...c};delete clean.notes;if(c.task)clean.task=visibleTask(c.task);return clean;});
 const tasks=s.tasks.filter(t=>visibleIds.has(t.id)).map(visibleTask);
 return {range:s.r,timezone:s.a.timezone,defaultMinutes:s.a.defaultMinutes,tasks,candidates,candidateTotal,candidateOffset,candidateLimit,hasMoreCandidates:candidateOffset+candidates.length<candidateTotal,scheduled,busy,warnings:b.warnings,conflicts:b.conflicts};
}
async function recordTasks(kind,key,changes,extraWrites=[]){
 const batch={id:key,kind,createdAt:await clock.now(),changes,undone:false};
 return result([...extraWrites,...await historyWrites(batch)],{id:key,applied:changes.length,task:changes.length===1?changes[0].after:undefined});
}
export async function taskCreate(input){
 const a=await availabilityGet(),location=taskLocation(input.location),fields={...input};delete fields.location;
 const precise=['plannedStartAt','plannedEndAt','plannedTimezone'].some(k=>fields[k]!=null);
 if(precise){
  if(!fields.plannedStartAt||!fields.plannedEndAt||!fields.plannedTimezone)throw Error('起止时间需同时填写开始、结束和时区');
  fields.plannedStartAt=utcInstant(fields.plannedStartAt);fields.plannedEndAt=utcInstant(fields.plannedEndAt);
  const duration=(Date.parse(fields.plannedEndAt)-Date.parse(fields.plannedStartAt))/60000;
  if(!Number.isSafeInteger(duration)||duration<1)throw Error('结束时间必须晚于开始时间，且时长为整数分钟');
  fields.estimatedMinutes=duration;
 }else{
  if(fields.locked===true)throw Error('固定时间需先设置开始与结束时间');
  // Omitted values keep the original service default. Explicit null represents
  // the new title-only/no-time creation choice and must survive persistence.
  fields.estimatedMinutes=Object.prototype.hasOwnProperty.call(input,'estimatedMinutes')?input.estimatedMinutes:a.defaultMinutes;
 }
 const created=await prepare('task.create',fields),after=await task('task.get',{id:created.id});
 const content=location?{id:after.id,location}:null;
 return recordTasks('create',await ids.new(),[{taskId:after.id,before:null,after,...(content?{beforeContent:null,afterContent:content}:{})}],content?[write('taskContent',content)]:[]);
}
export async function taskUpdate({id,changes,expectedUpdatedAt,expectedValues}){
 const before=await task('task.get',{id});if(!before||before.deletedAt||before.archivedAt||before.completedAt)throw Error('任务不可编辑');await requireActiveTask(id);
 if(Object.keys(changes||{}).some(k=>!['title','notes','dueDate','dueAt','dueTimezone','locked','estimatedMinutes','priority','location'].includes(k)))throw Error('安排时间请使用操作预览');
 if(changes.locked===true&&(!before.plannedStartAt||!before.plannedEndAt))throw Error('固定时间需先设置开始与结束时间');
 const fields={...changes};delete fields.location;
 const content=Object.prototype.hasOwnProperty.call(changes,'location')?await contentDelta(id,taskLocation(changes.location)):null;
 await prepare('task.updateFields',{id,changes:fields,...(expectedUpdatedAt!==undefined?{expectedUpdatedAt}:{}),expectedValues:expectedValues||before});
 let after=await task('task.get',{id});
 if(content&&canonical(after)===canonical(before)){
  await prepare('task.restore',{id,expected:before,value:{...before,updatedAt:await nextTaskRevision(before)}});
  after=await task('task.get',{id});
 }
 if(canonical(after)===canonical(before))return result([],{unchanged:true,task:before});
 const writes=content?[{collection:'taskContent',id,value:content.afterContent}]:[],history=[];
 for(const old of changes.locked!==undefined?await relatedOccurrences([id]):[]){const updated={...old,locked:changes.locked};writes.push(write('occurrences',updated));history.push({occurrenceId:old.id,beforeOccurrence:old,afterOccurrence:updated});}
 if(history.length>1)throw Error('任务绑定了多个规划实例，请先整理实例');
 return recordTasks('edit',await ids.new(),[{taskId:id,before,after,...history[0],...(content||{})}],writes);
}
function utcInstant(value){if(typeof value!=='string'||!/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,6})?Z$/.test(value)||!Number.isFinite(Date.parse(value)))throw Error('安排需为有效 UTC 时间');day(value.slice(0,10));if(new Date(value).toISOString().slice(0,19)!==value.slice(0,19))throw Error('安排时间无效');return new Date(value).toISOString();}
async function editable(t){if(!t||t.completedAt||t.deletedAt||t.archivedAt)throw Error('任务已完成、删除或归档');await requireActiveTask(t.id);if(t.locked)throw Error('固定时间任务需先解除固定');}
async function deadlineFor(t,timezone){if(!t.dueDate)return null;if(t.dueAt)return utcInstant(t.dueAt);return instant(add(t.dueDate,1),'00:00',t.dueTimezone||timezone||(await availabilityGet()).timezone);}
async function pastTimeWarnings(slots) {
 const now = Date.parse(await clock.now());
 return slots.some(slot => Date.parse(slot.plannedStartAt) < now) ? ['所选开始时间已过去，仍可保存安排。'] : [];
}
export async function operationPreview(input){
 const {kind='move',taskId,targetTaskId}=input;
 if(input.scope&&!['only','following'].includes(input.scope))throw Error('调整范围无效');
 if(!['move','swap','resize'].includes(kind))throw Error('插入顺延需先明确可安排时段和搜索上限');
 const a=await availabilityGet(),first=await task('task.get',{id:taskId});await editable(first);
 const changes=[],zone=input.timezone||input.plannedTimezone||a.timezone;
 if(kind==='swap'){
  const second=await task('task.get',{id:targetTaskId});await editable(second);if(first.id===second.id||!first.plannedStartAt||!second.plannedStartAt)throw Error('交换需选择两个已有安排');
  for(const [current,target] of [[first,second],[second,first]]){const duration=Date.parse(current.plannedEndAt)-Date.parse(current.plannedStartAt);changes.push({taskId:current.id,before:current,fields:{plannedStartAt:target.plannedStartAt,plannedEndAt:new Date(Date.parse(target.plannedStartAt)+duration).toISOString(),plannedTimezone:target.plannedTimezone}});}
 }else if(kind==='resize'){
  if(!first.plannedStartAt||!first.plannedEndAt)throw Error('调整时长需要已有安排');
  const startAt=first.plannedStartAt;let endAt;
  if(input.plannedEndAt)endAt=utcInstant(input.plannedEndAt);
  else if(input.end){minute(input.end);const date=input.endDate||input.date||(await localPositions([{startAt:first.plannedStartAt,endAt:first.plannedEndAt}],zone))[0].startDate;day(date);endAt=await instant(date,input.end,zone);}
  else throw Error('请选择调整后的结束时间');
  changes.push({taskId:first.id,before:first,fields:{plannedStartAt:startAt,plannedEndAt:endAt,plannedTimezone:first.plannedTimezone||zone}});
 }else{
  let startAt,endAt;
  if(input.preserveDuration!==undefined&&typeof input.preserveDuration!=='boolean')throw Error('保留时长需为开关');
  if(input.date){day(input.date);minute(input.start);startAt=await instant(input.date,input.start,zone);}
  else startAt=utcInstant(input.plannedStartAt);
  if(input.preserveDuration){const duration=first.plannedStartAt&&first.plannedEndAt?Date.parse(first.plannedEndAt)-Date.parse(first.plannedStartAt):(first.estimatedMinutes||a.defaultMinutes)*60000;endAt=new Date(Date.parse(startAt)+duration).toISOString();}
  else if(input.date&&input.end){minute(input.end);endAt=await instant(input.endDate||input.date,input.end,zone);}
  else endAt=input.plannedEndAt?utcInstant(input.plannedEndAt):new Date(Date.parse(startAt)+(first.estimatedMinutes||a.defaultMinutes)*60000).toISOString();
  changes.push({taskId:first.id,before:first,fields:{plannedStartAt:startAt,plannedEndAt:endAt,plannedTimezone:zone}});
 }
 const cancelled=await cancelledTaskIds(),seriesOccurrences=await all('occurrences'),origin=seriesOccurrences.find(o=>o.taskId===taskId&&o.seriesId),series=origin?await data.get('series',origin.seriesId):null;
 if(input.scope==='following'){
  if(kind!=='move'||!origin||!series)throw Error('本次及以后只适用于批量任务移动');
  const delta=Date.parse(changes[0].fields.plannedStartAt)-Date.parse(first.plannedStartAt);
  for(const occurrence of seriesOccurrences.filter(o=>o.seriesId===origin.seriesId&&o.sequence>origin.sequence).sort((a,b)=>a.sequence-b.sequence)){
   const current=await task('task.get',{id:occurrence.taskId});if(!current||current.completedAt||current.deletedAt||current.archivedAt||cancelled.has(current.id))continue;
   const actual=await clock.toLocal({utc:current.plannedStartAt,zone:series.draft.timezone}),actualEnd=await clock.toLocal({utc:current.plannedEndAt,zone:series.draft.timezone});
   if(occurrence.manualAdjusted||actual.date!==occurrence.date||actual.time!==occurrence.start||actualEnd.time!==occurrence.end)throw Error('后续第'+(occurrence.sequence+1)+'次已有手动安排，请仅调整本次或逐项处理');await editable(current);
   changes.push({taskId:current.id,before:current,fields:{plannedStartAt:new Date(Date.parse(current.plannedStartAt)+delta).toISOString(),plannedEndAt:new Date(Date.parse(current.plannedEndAt)+delta).toISOString(),plannedTimezone:current.plannedTimezone}});
  }
 }
 const overdue=[],conflicts=[];
 if(series&&kind==='move'){
  for(const change of changes){const start=await clock.toLocal({utc:change.fields.plannedStartAt,zone:series.draft.timezone}),end=await clock.toLocal({utc:change.fields.plannedEndAt,zone:series.draft.timezone}),window=series.draft.rules.timeWindow;if(start.date!==end.date||!series.draft.rules.weekdays.includes(weekday(start.date))||minute(start.time)<minute(window.start)||minute(end.time)>minute(window.end))conflicts.push(change.before.title+'：调整不符合批量任务的星期或允许时段规则');}
  const dates=[];for(const occurrence of seriesOccurrences.filter(o=>o.seriesId===series.id).sort((a,b)=>a.sequence-b.sequence)){const changed=changes.find(c=>c.taskId===occurrence.taskId),current=changed?.before||await task('task.get',{id:occurrence.taskId});if(!current||current.deletedAt||current.archivedAt||cancelled.has(current.id))continue;const local=await clock.toLocal({utc:changed?.fields.plannedStartAt||current.plannedStartAt,zone:series.draft.timezone});dates.push({date:local.date,changed:!!changed,sequence:occurrence.sequence});}
  for(let i=1;i<dates.length;i++)if(dates[i].changed||dates[i-1].changed){const gap=Math.round((Date.parse(dates[i].date)-Date.parse(dates[i-1].date))/86400000),interval=series.draft.rules.interval;if(gap<interval.minDays||gap>interval.maxDays)conflicts.push('第'+(dates[i-1].sequence+1)+'次与第'+(dates[i].sequence+1)+'次相隔'+gap+'天，需满足'+interval.minDays+'～'+interval.maxDays+'天');}
 }
 for(const c of changes){const duration=(Date.parse(c.fields.plannedEndAt)-Date.parse(c.fields.plannedStartAt))/60000;if(!Number.isInteger(duration)||duration<1)throw Error('安排时长需为正整数分钟');c.fields.estimatedMinutes=duration;const deadline=await deadlineFor(c.before,a.timezone);if(deadline&&Date.parse(c.fields.plannedEndAt)>Date.parse(deadline))overdue.push({taskId:c.taskId,title:c.before.title,dueDate:c.before.dueDate,dueAt:c.before.dueAt||null});}
 const positions=await localPositions(changes.map(c=>({startAt:c.fields.plannedStartAt,endAt:c.fields.plannedEndAt})),a.timezone),starts=positions.map(p=>p.startDate),ends=positions.map(p=>p.endDate);
 const from=starts.sort()[0],to=ends.sort()[ends.length-1],days=Math.round((Date.parse(to)-Date.parse(from))/86400000)+1;
 if(days>30)throw Error('单次操作涉及的日期跨度超过30天，请分开调整');
 const s={a,r:{startDate:from,endDate:to,days},records:await relatedOccurrences(changes.map(c=>c.taskId))},busy=await busyState(s,{includeBlocks:false}),ids=new Set(changes.map(c=>c.taskId));
 const occupancy=[...busy.tasks.filter(t=>!ids.has(t.id)&&!busy.cancelled.has(t.id)).map(t=>({id:t.id,title:t.title,startAt:t.plannedStartAt,endAt:t.plannedEndAt})),...busy.courseItems];
 for(const c of changes){const position={startAt:c.fields.plannedStartAt,endAt:c.fields.plannedEndAt};for(const b of occupancy)if(intervalsOverlap(position,b))conflicts.push(c.before.title+'：与已有占用冲突');for(const b of s.a.busy.filter(b=>b.date>=from&&b.date<=to)){const block={startAt:await instant(b.date,b.start,a.timezone),endAt:await instant(b.date,b.end,a.timezone)};if(intervalsOverlap(position,block))conflicts.push(c.before.title+'：与手动占用冲突');}}
 if(changes.length===2&&intervalsOverlap({startAt:changes[0].fields.plannedStartAt,endAt:changes[0].fields.plannedEndAt},{startAt:changes[1].fields.plannedStartAt,endAt:changes[1].fields.plannedEndAt}))conflicts.push('交换后的两个安排互相重叠');
 conflicts.push(...busy.conflicts);
 const occurrences=s.records.filter(o=>ids.has(o.taskId));
 const expectedTasks=input.expectedTasks||{},normalizedExpected={};if(!expectedTasks||Array.isArray(expectedTasks)||typeof expectedTasks!=='object'||Object.keys(expectedTasks).some(id=>!ids.has(id)))throw Error('任务版本依据无效');for(const c of changes){const expected=expectedTasks[c.taskId];if(expected!==undefined){if(!expected||typeof expected!=='object'||Array.isArray(expected))throw Error('任务版本依据无效');const matches=expected.revisionToken!==undefined?expected.revisionToken===revisionToken(c.before):Object.keys(expected).length>0&&Object.entries(expected).every(([key,value])=>canonical(c.before[key]??null)===canonical(value??null));if(!matches)throw Error('任务已变更，请刷新后重新安排');}normalizedExpected[c.taskId]={revisionToken:revisionToken(c.before)};}
 const previewBlocks=changes.map((c,i)=>({id:c.taskId,colorKey:c.taskId,title:c.before.title,start:positions[i].startDate+'T'+positions[i].start+':00',end:positions[i].endDate+'T'+positions[i].end+':00',durationMinutes:c.fields.estimatedMinutes,deadlineSummary:c.before.dueDate?'截'+c.before.dueDate.slice(5).replace('-','/'):'',fixed:!!c.before.locked,readOnly:false}));
 const undoOccupancy=await captureUndoOccupancy({changes},a);
 const warnings=await pastTimeWarnings(changes.map(c=>c.fields));
 return {schemaVersion:1,kind,warnings,undoOccupancy,input:{...input,expectedTasks:normalizedExpected},previewBlocks,previewLabel:(kind==='swap'?'交换':kind==='resize'?'调整时长':'移动')+' · '+changes.length+'项',changes,overdue,conflicts:[...new Set(conflicts)],confirmable:!conflicts.length,basis:canonical({tasks:changes.map(c=>c.before),occurrences,availability:a,occupancy:busy.tasks.map(boardTask),courseItems:busy.courseItems,courseStatus:busy.courseStatus,undoOccupancy})};
}
export async function operationApply({operationKey,preview,allowOverdue=false}){
 if(typeof operationKey!=='string'||!operationKey||operationKey.length>200)throw Error('缺少操作键');
 const request=operationRequest(preview,allowOverdue),old=await alreadyApplied(operationKey,request,preview?.kind);if(old)return old;
 if(preview?.schemaVersion!==1)throw Error('操作预览版本无效');const fresh=await operationPreview(preview.input);
 if(fresh.basis!==preview.basis||canonical(fresh.changes)!==canonical(preview.changes)||canonical(fresh.overdue)!==canonical(preview.overdue)||canonical(fresh.undoOccupancy)!==canonical(preview.undoOccupancy))throw Error('预览依据已变化，请重新预览');
 if(!fresh.confirmable)throw Error(fresh.conflicts.join('；'));if(fresh.overdue.length&&!allowOverdue)throw Error('安排超过截止，请明确确认后重试');
 const changes=[],writes=[];
 for(const c of fresh.changes){await prepare('task.updateFields',{id:c.taskId,expectedValues:c.before,changes:c.fields});const after=await task('task.get',{id:c.taskId}),occurrences=await relatedOccurrences([c.taskId]);if(occurrences.length>1)throw Error('任务绑定多个规划实例，无法整体调整');let delta={};if(occurrences.length){const beforeOccurrence=occurrences[0],local=await clock.toLocal({utc:after.plannedStartAt,zone:after.plannedTimezone}),afterOccurrence={...beforeOccurrence,date:local.date,estimatedMinutes:after.estimatedMinutes,locked:after.locked,status:'confirmed',...(beforeOccurrence.seriesId?{manualAdjusted:true}:{})};writes.push(write('occurrences',afterOccurrence));delta={occurrenceId:beforeOccurrence.id,beforeOccurrence,afterOccurrence};}changes.push({taskId:c.taskId,before:c.before,after,...delta});}
 const batch={id:operationKey,kind:fresh.kind,undoOccupancy:fresh.undoOccupancy,createdAt:await clock.now(),request,changes,undone:false};return result([...writes,...await historyWrites(batch)],{id:operationKey,applied:changes.length});
}

export async function operationInspect({proposal,timezone,expectedTasks}){
 try{
  if(!proposal||typeof proposal!=='object')throw Error('缺少安排预览');
  if(proposal.intent&&!['move','resize','swap','insert'].includes(proposal.intent))throw Error('不支持的安排操作');
  if(proposal.intent==='insert')throw Error('插入顺延的可安排时段与搜索上限尚待确认');
  const start=proposal.start,end=proposal.end;
  const input=proposal.intent==='swap'?{kind:'swap',taskId:proposal.taskId||proposal.id,targetTaskId:proposal.targetTaskId||proposal.targetId}:{kind:proposal.intent==='resize'?'resize':'move',preserveDuration:proposal.intent!=='resize'&&(proposal.preserveDuration??true),taskId:proposal.taskId||proposal.id,date:start?.slice(0,10),start:start?.slice(11,16),endDate:end?.slice(0,10),end:end?.slice(11,16)};
  const expected=expectedTasks||proposal.expectedTasks,selectedExpected=expected?Object.fromEntries([input.taskId,input.targetTaskId].filter(id=>id&&expected[id]!==undefined).map(id=>[id,expected[id]])):null;
  const preview=await operationPreview({...input,...(timezone?{timezone}:{}),...(selectedExpected?{expectedTasks:selectedExpected}:{})});
  return {previewBlocks:preview.previewBlocks,previewLabel:[preview.previewLabel,...preview.warnings].join(' · '),conflicts:preview.conflicts,overdue:preview.overdue,valid:preview.confirmable};
 }catch(error){return {previewBlocks:[],previewLabel:'无法安排',conflicts:[typeof error?.message==='string'?error.message:String(error)],overdue:[],valid:false};}
}

// A series is an explicit, user-confirmed rolling instruction. Its existing
// occurrences are immutable inputs to replenishment, including manual moves.
async function creationPlan(input,{seriesId='draft',series=null,reserved=[]}={}){
 const global=await availabilityGet(),zone=input.timezone||global.timezone,today=await clock.today(zone),draft=creationDraft(input,today,zone);
 if(!series&&draft.firstDate<today)throw Error('首次日期不能早于今天');
 const startDate=today,endDate=add(today,29),a={...global,timezone:zone},records=await all('occurrences'),tasks=await taskRows();
 const seriesTasks=new Set(records.filter(o=>o.seriesId===seriesId).map(o=>o.taskId)),localTasks=[];for(const t of tasks){if(t.plannedStartAt&&seriesTasks.has(t.id)){const local=await clock.toLocal({utc:t.plannedStartAt,zone});localTasks.push({...t,plannedDate:local.date});}else localTasks.push(t);}
 const s={a,today,r:{startDate,endDate,days:30}},busy=await busyState(s),adjustments=input.adjustments||[];
 // Exclude the whole current minute before the five-minute search. This also
 // leaves review time when a preview starts exactly at a clock-minute boundary.
 // Only the chosen slots enter the preview basis, never volatile clock seconds.
 const now=await clock.now(),localNow=await clock.toLocal({utc:now,zone});
 busy.blocks.push({date:localNow.date,start:0,end:Math.min(1440,minute(localNow.time)+1)});
 for(const p of await localPositions(reserved.map(c=>({startAt:c.plannedStartAt,endAt:c.plannedEndAt})),zone))for(let d=p.startDate;d<=p.endDate;d=add(d,1)){const from=d===p.startDate?p.startMinute:0,to=d===p.endDate?p.endMinute:1440;if(from<to)busy.blocks.push({date:d,start:from,end:to});}
 if(!Array.isArray(adjustments)||adjustments.length>200)throw Error('调整项最多200个');
 const planned=arrangeCreation(draft,{seriesId,startDate,endDate,records,tasks:localTasks,a,busy:busy.blocks,adjustments});
 const conflicts=[...busy.conflicts,...planned.conflicts];
 for(const c of planned.assigned){try{c.plannedStartAt=await instant(c.date,c.start,zone);c.plannedEndAt=await instant(c.date,c.end,zone);c.plannedTimezone=zone;if(c.plannedStartAt<now)conflicts.push(c.title+'：安排时间已过去');}catch(e){conflicts.push(String(e));}}
 const normalized={...draft,...(adjustments.length?{adjustments}:{} )};
 return {schemaVersion:1,input:normalized,startDate,endDate,...planned,conflicts,warnings:[...busy.warnings,...planned.warnings],confirmable:!conflicts.length&&!planned.unassigned.length&&planned.assigned.length>0,basis:canonical({draft,series,records,tasks,a,today,reserved,courseItems:busy.courseItems,courseStatus:busy.courseStatus})};
}
export async function creationPreview(input){return creationPlan(input);}
async function createSeriesTasks(series,assigned){
 const writes=[],changes=[];
 for(const c of assigned){const occurrenceId=series.id+':batch:'+c.sequence;if(await data.get('occurrences',occurrenceId))throw Error('实例已存在，请刷新安排');
  const created=await prepare('task.create',{title:series.draft.title,notes:series.draft.notes,estimatedMinutes:c.estimatedMinutes,priority:c.priority,plannedStartAt:c.plannedStartAt,plannedEndAt:c.plannedEndAt,plannedTimezone:c.plannedTimezone,locked:false});
  const after=await task('task.get',{id:created.id}),occurrence={...c,id:occurrenceId,seriesId:series.id,taskId:after.id,status:'confirmed',createdByPlanner:true};
  for(const k of ['plannedStartAt','plannedEndAt','plannedTimezone'])delete occurrence[k];
  const content=series.draft.location?{id:after.id,location:series.draft.location}:null;if(content)writes.push(write('taskContent',content));
  writes.push(write('occurrences',occurrence));changes.push({taskId:after.id,before:null,after,occurrenceId,beforeOccurrence:null,afterOccurrence:occurrence,...(content?{beforeContent:null,afterContent:content}:{})});
 }
 return {writes,changes};
}
export async function creationApply({creationKey,preview}){
 if(typeof creationKey!=='string'||!creationKey||creationKey.length>160)throw Error('缺少有效创建键');
 const request=canonical({creation:preview?.input}),old=await alreadyApplied(creationKey,request,'series-create');if(old)return old;
 if(preview?.schemaVersion!==1)throw Error('预览版本无效');const fresh=await creationPreview(preview.input);
 if(fresh.basis!==preview.basis||canonical(fresh.assigned)!==canonical(preview.assigned)||canonical(fresh.unassigned)!==canonical(preview.unassigned))throw Error('预览依据已变化，请重新预览');
 if(!fresh.confirmable)throw Error('请先处理所有未安排项和规则冲突');
 if(await data.get('series',creationKey))throw Error('创建键已被使用');
 const now=await clock.now(),draft={...fresh.input};delete draft.adjustments;
 const series={id:creationKey,draft,status:'active',createdAt:now,windowThrough:fresh.endDate,lastAttemptDate:fresh.startDate,blocked:[]};
 const applied=await createSeriesTasks(series,fresh.assigned),batch={id:creationKey,kind:'series-create',request,createdAt:now,undone:false,changes:applied.changes,seriesChanges:[{id:series.id,before:null,after:series}]};
 return result([...applied.writes,write('series',series),...await historyWrites(batch)],{id:creationKey,seriesId:series.id,applied:applied.changes.length});
}
export async function rollingPreview(){
 const plans=[],reserved=[];for(const series of await all('series'))if(series.status==='active'&&series.draft.autoExtend!==false){const preview=await safeSeriesPlan(series,reserved);plans.push({seriesId:series.id,preview});if(!preview.conflicts.length)reserved.push(...preview.assigned);}
 return {schemaVersion:1,plans,assignedCount:plans.reduce((n,p)=>n+(p.preview.conflicts.length?0:p.preview.assigned.length),0),blocked:plans.filter(p=>p.preview.conflicts.length||p.preview.unassigned.length).map(p=>({seriesId:p.seriesId,title:p.preview.input.title,reasons:[...p.preview.conflicts,...p.preview.unassigned.map(c=>c.reason)]}))};
}
async function safeSeriesPlan(series,reserved=[]){try{return await creationPlan(series.draft,{seriesId:series.id,series,reserved});}catch(error){const today=await clock.today();return {schemaVersion:1,input:series.draft,startDate:today,endDate:add(today,29),assigned:[],unassigned:[],conflicts:[String(error)],warnings:[],confirmable:false,basis:canonical(series)};}}
async function applyRollingPlans(preview,key,request,kind='rolling'){
 const writes=[],changes=[],seriesChanges=[],blocked=[];
 for(const plan of preview.plans){const before=await data.get('series',plan.seriesId);if(!before||before.status!=='active'||before.draft.autoExtend===false)throw Error('持续规划规则已改变');
  const p=plan.preview,reasons=[...p.conflicts,...p.unassigned.map(c=>c.reason)],assigned=p.conflicts.length?[]:p.assigned;
  const applied=await createSeriesTasks(before,assigned);writes.push(...applied.writes);changes.push(...applied.changes);
  const after={...before,lastAttemptDate:p.startDate,windowThrough:reasons.length?before.windowThrough:p.endDate,blocked:reasons};if(canonical(after)!==canonical(before)){writes.push(write('series',after));seriesChanges.push({id:before.id,before,after});}if(reasons.length)blocked.push({seriesId:before.id,reasons});
 }
 if(!writes.length)return result([write('receipts',{id:key,kind,request,createdAt:await clock.now()})],{id:key,applied:0,blocked,skipped:true});
 const batch={id:key,kind,request,createdAt:await clock.now(),undone:false,changes,seriesChanges};
 return result([...writes,...await historyWrites(batch)],{id:key,applied:changes.length,blocked});
}
export async function rollingApply({operationKey,preview}){
 if(typeof operationKey!=='string'||!operationKey||operationKey.length>160)throw Error('缺少操作键');const request=canonical({rolling:preview}),old=await alreadyApplied(operationKey,request,'rolling');if(old)return old;
 const fresh=await rollingPreview();if(preview?.schemaVersion!==1||canonical(fresh)!==canonical(preview))throw Error('补齐依据已改变，请刷新');return applyRollingPlans(fresh,operationKey,request);
}
export async function seriesReplenish({ruleId,event}){
 if(ruleId!=='rolling-series'||event?.type!=='host.clock.tick')throw Error('仅支持系统时钟触发的持续补齐');
 const plans=[],reserved=[];for(const series of await all('series'))if(series.status==='active'&&series.draft.autoExtend!==false){const today=await clock.today(series.draft.timezone);if(!series.blocked?.length&&(series.lastAttemptDate===today||series.windowThrough>=add(today,29)))continue;const preview=await safeSeriesPlan(series,reserved);plans.push({seriesId:series.id,preview});if(!preview.conflicts.length)reserved.push(...preview.assigned);}
 if(!plans.length)return result([],{applied:0,skipped:true});const key=await ids.new();return applyRollingPlans({plans},key,canonical({automation:'rolling-series',plans}));
}

export async function seriesTaskContext({taskId}){
 const cancelled=await cancelledTaskIds(),records=(await all('occurrences')).filter(o=>o.seriesId),current=records.find(o=>o.taskId===taskId);
 if(!current)return {seriesId:null};const series=await data.get('series',current.seriesId);if(!series)return {seriesId:null};
 const rows=[];for(const o of records.filter(o=>o.seriesId===current.seriesId).sort((a,b)=>a.sequence-b.sequence)){const t=await task('task.get',{id:o.taskId});if(!t||t.deletedAt||t.archivedAt||!t.plannedStartAt||cancelled.has(t.id))continue;const local=await clock.toLocal({utc:t.plannedStartAt,zone:series.draft.timezone}),end=await clock.toLocal({utc:t.plannedEndAt,zone:series.draft.timezone});rows.push({taskId:t.id,title:t.title,date:local.date,sequence:o.sequence,manual:!!o.manualAdjusted||local.date!==o.date||local.time!==o.start||end.time!==o.end,completed:!!t.completedAt,locked:!!t.locked});}
 const index=rows.findIndex(r=>r.taskId===taskId);
 return {seriesId:series.id,rules:series.draft.rules,current:rows[index]||{sequence:current.sequence},previous:index>0?rows[index-1]:null,next:index>=0?rows[index+1]||null:null,following:rows.filter(r=>r.sequence>current.sequence&&!r.completed),timezone:series.draft.timezone};
}

export async function cancelledTasksList(){
 const states=new Map((await all('taskStates')).filter(s=>s.cancelledAt).map(s=>[s.id,s]));
 return (await taskRows()).filter(t=>states.has(t.id)&&!t.deletedAt&&!t.archivedAt)
  .map(t=>({...boardTask(t),cancelledAt:states.get(t.id).cancelledAt}))
  .sort((a,b)=>b.cancelledAt.localeCompare(a.cancelledAt)||a.title.localeCompare(b.title)||a.id.localeCompare(b.id));
}

// A batch-management entry is a series, never a grouping by task title or an
// operation-history batch. Completed and manually adjusted tasks remain facts.
async function requireSeries(id) {
 if(typeof id!=='string'||!id)throw Error('缺少批次');
 const value=await data.get('series',id);if(!value)throw Error('批次已不存在，请返回列表刷新');return value;
}
const seriesStatusValue=s=>s.status==='active'&&s.draft.autoExtend===false?'paused':s.status;
function checkSeriesRevision(s,expected){if(typeof expected!=='string'||expected!==canonical(s))throw Error('批次已变更，请刷新后重试');}
function seriesOperationKey(key){if(typeof key!=='string'||!key||key.length>160)throw Error('缺少有效操作键');}
async function seriesSummary(s,records,tasks,cancelled,now) {
 const byTask=new Map(tasks.map(t=>[t.id,t])),rows=[],timezone=s.draft.timezone;
 const source=records.filter(o=>o.seriesId===s.id&&byTask.has(o.taskId)).map(o=>({o,t:byTask.get(o.taskId)})).filter(({t})=>!t.deletedAt&&!t.archivedAt);
 for(let offset=0;offset<source.length;offset+=128){
  const chunk=source.slice(offset,offset+128),scheduled=chunk.filter(({t})=>t.plannedStartAt&&t.plannedEndAt),positions=await localPositions(scheduled.map(({t})=>({startAt:t.plannedStartAt,endAt:t.plannedEndAt})),timezone),byId=new Map(scheduled.map(({t},i)=>[t.id,positions[i]]));
  for(const {o,t} of chunk){const p=byId.get(t.id),status=cancelled.has(t.id)?'cancelled':t.completedAt?'completed':'pending';rows.push({taskId:t.id,occurrenceId:o.id,sequence:o.sequence,title:t.title,date:p?.startDate||o.date||null,start:p?.start||null,end:p?.end||null,endDate:p?.endDate||null,status,manual:!!o.manualAdjusted||!!p&&(p.startDate!==o.date||p.start!==o.start||p.end!==o.end),locked:!!t.locked,updatedAt:t.updatedAt,completedAt:t.completedAt||null,plannedStartAt:t.plannedStartAt||null});}
 }
 rows.sort((a,b)=>(a.date||'9999').localeCompare(b.date||'9999')||(a.start||'').localeCompare(b.start||'')||a.sequence-b.sequence||a.taskId.localeCompare(b.taskId));
 const next=rows.find(r=>r.status==='pending'&&r.plannedStartAt&&r.plannedStartAt>=now)||null;
 return {id:s.id,title:s.draft.title,status:seriesStatusValue(s),draft:s.draft,revision:canonical(s),createdAt:s.createdAt,windowThrough:s.windowThrough,blocked:s.blocked||[],blockedCount:(s.blocked||[]).length,completedCount:rows.filter(r=>r.status==='completed').length,pendingCount:rows.filter(r=>r.status==='pending').length,cancelledCount:rows.filter(r=>r.status==='cancelled').length,next,timezone,rows};
}
export async function seriesList({search='',status='all'}={}) {
 if(typeof search!=='string'||search.length>300)throw Error('搜索内容最多300字');if(!['all','active','paused','ended'].includes(status))throw Error('批次筛选无效');
 const [series,records,tasks,cancelled,now]=await Promise.all([all('series'),all('occurrences'),taskRows(),cancelledTaskIds(),clock.now()]),counts={all:series.length,active:0,paused:0,ended:0},items=[];
 for(const s of series){const state=seriesStatusValue(s);counts[state]=(counts[state]||0)+1;if(status!=='all'&&state!==status||!s.draft.title.toLocaleLowerCase().includes(search.trim().toLocaleLowerCase()))continue;const item=await seriesSummary(s,records,tasks,cancelled,now);delete item.rows;items.push(item);}
 items.sort((a,b)=>Number(a.status==='ended')-Number(b.status==='ended')||Number(a.status==='paused')-Number(b.status==='paused')||b.createdAt.localeCompare(a.createdAt)||a.id.localeCompare(b.id));
 return {items,counts};
}
export async function seriesGet({id}) {
 const s=await requireSeries(id),[records,tasks,cancelled,now]=await Promise.all([all('occurrences'),taskRows(),cancelledTaskIds(),clock.now()]);
 return {...await seriesSummary(s,records,tasks,cancelled,now),today:await clock.today(s.draft.timezone)};
}
async function seriesHistory(kind,key,request,before,after) {
 const batch={id:key,kind,request,createdAt:await clock.now(),undone:false,changes:[],seriesChanges:[{id:before.id,before,after}]};
 return result([write('series',after),...await historyWrites(batch)],{id:key,seriesId:before.id,status:seriesStatusValue(after),revision:canonical(after)});
}
export async function seriesStatus({id,status,expectedRevision,operationKey}) {
 seriesOperationKey(operationKey);if(!['active','paused','ended'].includes(status))throw Error('批次状态无效');
 const request=canonical({id,status,expectedRevision}),old=await alreadyApplied(operationKey,request,'series-status');if(old)return old;
 const before=await requireSeries(id);checkSeriesRevision(before,expectedRevision);
 if(before.status==='ended'&&status!=='ended')throw Error('已结束的批次不能恢复，请新建批量任务');
 if(seriesStatusValue(before)===status)return result([write('receipts',{id:operationKey,kind:'series-status',request,createdAt:await clock.now()})],{seriesId:id,status,revision:canonical(before),unchanged:true});
 const now=await clock.now(),after={...before,status,updatedAt:now,...(status==='active'?{draft:{...before.draft,autoExtend:true},lastAttemptDate:null}:{}),...(status==='ended'?{endedAt:now}:{})};
 return seriesHistory('series-status',operationKey,request,before,after);
}
export async function seriesUpdatePreview({id,changes,expectedRevision}) {
 const before=await requireSeries(id);checkSeriesRevision(before,expectedRevision);if(before.status==='ended')throw Error('已结束的批次不能编辑规则');
 if(!changes||Array.isArray(changes)||typeof changes!=='object'||!Object.keys(changes).length||Object.keys(changes).some(k=>!['title','notes','location','estimatedMinutes','priority','rules'].includes(k)))throw Error('批次修改字段无效');
 const today=await clock.today(before.draft.timezone),draft=creationDraft({...before.draft,...changes},today,before.draft.timezone),fields=Object.keys(changes).filter(k=>canonical(before.draft[k])!==canonical(draft[k]));
 return {schemaVersion:1,input:{id,changes,expectedRevision},basis:canonical(before),draft,changes:fields.map(field=>({field,before:before.draft[field]??null,after:draft[field]??null})),affectedExisting:0,confirmable:fields.length>0,summary:'仅影响后续生成的任务，已生成任务及完成记录保留'};
}
export async function seriesUpdateApply({operationKey,preview}) {
 seriesOperationKey(operationKey);const request=canonical({update:preview?.input}),old=await alreadyApplied(operationKey,request,'series-edit');if(old)return old;
 if(preview?.schemaVersion!==1)throw Error('规则预览版本无效');const fresh=await seriesUpdatePreview(preview.input);
 if(canonical(fresh)!==canonical(preview))throw Error('规则预览已变化，请重新预览');if(!fresh.confirmable)throw Error('规则没有变化');
 const before=await requireSeries(fresh.input.id),after={...before,draft:fresh.draft,blocked:[],lastAttemptDate:null,updatedAt:await clock.now()};
 return seriesHistory('series-edit',operationKey,request,before,after);
}
export async function seriesRetryPreview({id}) {
 const series=await requireSeries(id);if(seriesStatusValue(series)!=='active')throw Error('请先恢复批次，再补齐任务');const preview=await safeSeriesPlan(series,[]);
 return {schemaVersion:1,id,basis:canonical(series),plans:[{seriesId:id,preview}],assignedCount:preview.conflicts.length?0:preview.assigned.length,blocked:preview.conflicts.length||preview.unassigned.length?[{seriesId:id,title:series.draft.title,reasons:[...preview.conflicts,...preview.unassigned.map(c=>c.reason)]}]:[]};
}
export async function seriesRetryApply({operationKey,preview}) {
 seriesOperationKey(operationKey);const request=canonical({retry:preview}),old=await alreadyApplied(operationKey,request,'series-retry');if(old)return old;
 if(preview?.schemaVersion!==1)throw Error('补齐预览版本无效');const fresh=await seriesRetryPreview({id:preview.id});if(canonical(fresh)!==canonical(preview))throw Error('补齐依据已变化，请重新预览');
 return applyRollingPlans(fresh,operationKey,request,'series-retry');
}
export async function seriesTasksCancel({id,taskIds,expectedTasks,operationKey}) {
 seriesOperationKey(operationKey);if(!Array.isArray(taskIds)||!taskIds.length||taskIds.length>200||new Set(taskIds).size!==taskIds.length||taskIds.some(t=>typeof t!=='string'))throw Error('请选择1至200个不同任务');
 if(!expectedTasks||typeof expectedTasks!=='object'||Array.isArray(expectedTasks))throw Error('缺少任务版本，请重新选择');
 const request=canonical({id,taskIds,expectedTasks}),old=await alreadyApplied(operationKey,request,'series-cancel');if(old)return old;
 await requireSeries(id);const records=(await all('occurrences')).filter(o=>o.seriesId===id),cancelled=await cancelledTaskIds(),selected=[];
 for(const taskId of taskIds){if(!records.some(o=>o.taskId===taskId))throw Error('所选任务不属于此批次');const before=await task('task.get',{id:taskId});if(!before||before.deletedAt||before.archivedAt||before.completedAt||cancelled.has(taskId))throw Error('所选任务状态已变化，请重新选择');if(typeof expectedTasks[taskId]!=='string'||expectedTasks[taskId]!==before.updatedAt)throw Error('所选任务已修改，请重新选择');selected.push(before);}
 const writes=[],changes=[],taskStateChanges=[];
 for(const before of selected){const previous=await data.get('taskStates',before.id),cancel=await taskSetCancelled({id:before.id,cancelled:true,expectedUpdatedAt:before.updatedAt});writes.push(...cancel.writes);const after=await task('task.get',{id:before.id});changes.push({taskId:before.id,before,after});taskStateChanges.push({id:before.id,before:previous,after:cancel.writes[0].value});}
 const batch={id:operationKey,kind:'series-cancel',request,createdAt:await clock.now(),undone:false,changes,taskStateChanges};batch.undoOccupancy=await captureUndoOccupancy(batch,await availabilityGet());
 return result([...writes,...await historyWrites(batch)],{id:operationKey,seriesId:id,cancelled:changes.length});
}
