#!/usr/bin/env node
/**
 * Issue #25 acceptance fixtures (auditor-side, lives outside the worktree).
 * Seeds four browser graphs/runs to exercise Cap1/Cap2/Cap4 without a real browser/model:
 *   p25-live-log  running  · multiple tool_start/end (2 successes, a navigation 500-ish, a click
 *                            blocked), assistant_delta phases, a vision_downgraded row; two
 *                            trailing failures trigger the repeated-failure takeover bar.
 *   p25-auth-wall running  · browser_login checkpoint (detected auth wall → login drawer).
 *   p25-vision   succeeded · vision_downgraded in the execution-record timeline.
 *   p25-aborted  aborted   · node_aborted + usage → execution log '已中止'.
 * Isolation: only p25-* rows + p25-fixtures storage; never touches real provider_credentials.
 *
 * Archived seeder: postgres-js was removed in Stage B0; zero-Docker DB is embedded PGlite at .secondloop/dev/pglite (pixi run dev-local). Invoking fails fast; see .ux-audit/README.md.
 */
import { createHash } from 'node:crypto';
import { archivedFixtureDatabase as postgres } from './archived-fixture-db.mjs';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(HERE, '..');
const STORAGE_ROOT = process.env.SECONDLOOP_STORAGE_ROOT
  ? resolve(process.env.SECONDLOOP_STORAGE_ROOT)
  : join(REPO_ROOT, '.secondloop', 'storage');
const FIXTURE_STORAGE = join(STORAGE_ROOT, 'p25-fixtures');
const DATABASE_URL = process.env.SECONDLOOP_DATABASE_URL ?? 'pglite:.secondloop/dev/pglite';
const WORKSPACE_ID = 'workspace-selfhost';
const LIVE = 'p25-live-log';
const AUTH = 'p25-auth-wall';
const VISION = 'p25-vision';
const ABORT = 'p25-aborted';
const GRAPHS = [LIVE, AUTH, VISION, ABORT];
const LIVE_RUN = 'p25-live-log-run';
const AUTH_RUN = 'p25-auth-wall-run';
const VISION_RUN = 'p25-vision-run';
const ABORT_RUN = 'p25-aborted-run';
const RUNS = [LIVE_RUN, AUTH_RUN, VISION_RUN, ABORT_RUN];
const BUDGET = { maxSteps: 15, maxTokens: 8192, timeoutSec: 600 };
const LONG_URL = 'https://www.douyin.com/user/p25-example-user?from_tab_name=main&modal_id=7341122334455667788&utm_source=secondloop&utm_campaign=live_watch_split_view_log';
const BRIEF_TEXT = 'P25 验收输入：抖音用户 example 主页\n';
const OUT_TEXT = 'P25 产出：最近 20 条视频点赞清单\n';
const GRAPH_NAMES = {
  [LIVE]: 'P25 验收 · 实时日志分栏',
  [AUTH]: 'P25 验收 · 登录遮罩接管',
  [VISION]: 'P25 验收 · 视觉降级留痕',
  [ABORT]: 'P25 验收 · 中止终态留痕',
};
function canonicalJson(v){if(v===null)return'null';if(typeof v==='string')return JSON.stringify(v);if(typeof v==='number')return JSON.stringify(v);if(typeof v==='boolean')return v?'true':'false';if(Array.isArray(v))return`[${v.map(canonicalJson).join(',')}]`;const p=Object.keys(v).sort().filter(k=>v[k]!==undefined).map(k=>`${JSON.stringify(k)}:${canonicalJson(v[k])}`);return`{${p.join(',')}}`;}
function sha(t){return createHash('sha256').update(t,'utf8').digest('hex');}
function emptyBlackboard(){const entries={};const assetUris={};return{version:1,contentHash:sha(canonicalJson({entries,assetUris})),entries,assetUris};}
function artifactNode(id,label,media,card='single',extra={}){return{id,nodeType:'artifact',label,dataType:{media,cardinality:card},...extra};}
function port(slot,label,media){return{slot,label,required:true,dataType:{media,cardinality:'single'}};}
function skillStep(id,label,inputs,outputs,config={}){return{id,nodeType:'step',label,kind:'skill',executionTier:'agentic',skillRef:{skillId:'browser-agent',skillVersion:'1.0.0'},inputs,outputs,config,budget:{...BUDGET}};}
function dataEdge(nodes,source,target,slot){const s=nodes.find(n=>n.id===source);const direction=s?.nodeType==='artifact'?'artifact_to_step':'step_to_artifact';return{id:`e-${source}-${target}-${slot}`,source,target,slot,kind:'data',direction};}
function flowGraph(graphId,prefix,stepLabel,sourceUrl,outLabel='抓取结果',outType='json'){
  const briefId=`${prefix}-brief`,stepId=`${prefix}-step`,outId=`${prefix}-out`;
  const nodes=[artifactNode(briefId,'任务对象（抖音主页）','markdown','single',{sourceInput:{value:sourceUrl}}),skillStep(stepId,stepLabel,[port('target','任务对象','markdown')],[port('report',outLabel,outType)],{objective:`打开 ${sourceUrl} 并按任务说明抓取网页内容`}),artifactNode(outId,outLabel,outType,'single')];
  const edges=[dataEdge(nodes,briefId,stepId,'target'),dataEdge(nodes,stepId,outId,'report')];
  return{graph:{graphId,version:1,blackboardSchemaVersion:1,nodes,edges},ids:{briefId,stepId,outId},positions:{[briefId]:{x:0,y:0},[stepId]:{x:360,y:0},[outId]:{x:720,y:0}}};
}
function spec(g){
  switch(g){
    case LIVE:return flowGraph(LIVE,'p25ll','打开抖音主页抓取最近20个视频点赞数',LONG_URL);
    case AUTH:return flowGraph(AUTH,'p25aw','打开小红书创作者中心进入作品列表','https://creator.xiaohongshu.com/login');
    case VISION:return flowGraph(VISION,'p25vi','读取抖音主页并生成点赞清单','https://www.douyin.com/user/example','点赞清单','markdown');
    case ABORT:return flowGraph(ABORT,'p25ab','打开抖音主页并提取点赞清单','https://www.douyin.com/user/example','点赞清单','markdown');
  }
}
const ev=(runId,seq,nodeId,kind,payload={},attempt=1)=>({runId,seq,nodeId,attempt,kind,payload});
const ck=(runId,seq,nodeId,kind,payload)=>ev(runId,seq,nodeId,'checkpoint_waiting',{checkpointKind:kind,checkpointId:`${nodeId}-cp-${kind}`,runId,nodeId,attempt:1,...payload});

function liveEvents(ids){
  const s=ids.stepId;
  return [
    ev(LIVE_RUN,1,ids.briefId,'artifact_ready',{}),
    ev(LIVE_RUN,2,s,'node_started',{}),
    ev(LIVE_RUN,3,s,'browser_session_started',{browserSessionId:'p25-live-log-session',currentUrl:LONG_URL}),
    ev(LIVE_RUN,4,s,'assistant_delta',{phase:'analyzing',detail:'先确认页面已加载'}),
    ev(LIVE_RUN,5,s,'tool_start',{toolName:'browser_goto',toolCallId:'ll-goto',detail:'打开 www.douyin.com/user/p25-example-user'}),
    ev(LIVE_RUN,6,s,'tool_end',{toolName:'browser_goto',toolCallId:'ll-goto',status:'succeeded',ok:true}),
    ev(LIVE_RUN,7,s,'assistant_delta',{phase:'generating',detail:'整理要读取的输入'}),
    ev(LIVE_RUN,8,s,'tool_start',{toolName:'browser_snapshot',toolCallId:'ll-snap',detail:'读取页面快照'}),
    ev(LIVE_RUN,9,s,'tool_end',{toolName:'browser_snapshot',toolCallId:'ll-snap',status:'succeeded',ok:true}),
    ev(LIVE_RUN,10,s,'vision_downgraded',{reason:'当前模型无法读取网页截图，已切换为纯结构化文本模式继续执行'}),
    ev(LIVE_RUN,11,s,'assistant_delta',{phase:'tool_call',detail:'继续点击点赞按钮'}),
    ev(LIVE_RUN,12,s,'tool_start',{toolName:'browser_goto',toolCallId:'ll-goto2',detail:'重新打开 https://www.douyin.com/user/p25-example-user'}),
    ev(LIVE_RUN,13,s,'tool_end',{toolName:'browser_goto',toolCallId:'ll-goto2',status:'failed',ok:false,error:'page.goto: net::ERR_CONNECTION_REFUSED at https://www.douyin.com/user/p25-example-user'}),
    ev(LIVE_RUN,14,s,'tool_start',{toolName:'browser_click',toolCallId:'ll-click',detail:'page.click: Timeout 30000ms exceeded. locator(".like-btn") resolved to an element but element intercepts pointer events'}),
    ev(LIVE_RUN,15,s,'tool_end',{toolName:'browser_click',toolCallId:'ll-click',status:'failed',ok:false,error:'page.click: Timeout 30000ms exceeded. locator(".like-btn") element intercepts pointer events'}),
  ];
}
function authEvents(ids,deadline){
  const s=ids.stepId;
  return [
    ev(AUTH_RUN,1,ids.briefId,'artifact_ready',{}),
    ev(AUTH_RUN,2,s,'node_started',{}),
    ev(AUTH_RUN,3,s,'browser_session_started',{browserSessionId:'p25-auth-wall-session',currentUrl:'https://creator.xiaohongshu.com/login'}),
    ev(AUTH_RUN,4,s,'tool_start',{toolName:'browser_goto',toolCallId:'aw-goto',detail:'打开小红书登录页'}),
    ck(AUTH_RUN,5,s,'browser_login',{checkpointId:`${s}-cp-browser-login`,stallReason:'页面出现登录遮罩，需要人工登录后才能继续抓取作品列表。',browserSessionId:'p25-auth-wall-session',currentUrl:'https://creator.xiaohongshu.com/login',stepLabel:'打开小红书创作者中心进入作品列表',deadlineAtMs:deadline}),
  ];
}
function visionEvents(ids){
  const s=ids.stepId;
  return [
    ev(VISION_RUN,1,ids.briefId,'artifact_ready',{}),
    ev(VISION_RUN,2,s,'node_started',{}),
    ev(VISION_RUN,3,s,'browser_session_started',{browserSessionId:'p25-vision-session',currentUrl:'https://www.douyin.com/user/example'}),
    ev(VISION_RUN,4,s,'assistant_delta',{phase:'analyzing',detail:'先确认页面已加载'}),
    ev(VISION_RUN,5,s,'tool_start',{toolName:'browser_goto',toolCallId:'vi-goto',detail:'打开 www.douyin.com/user/example'}),
    ev(VISION_RUN,6,s,'tool_end',{toolName:'browser_goto',toolCallId:'vi-goto',status:'succeeded',ok:true}),
    ev(VISION_RUN,7,s,'vision_downgraded',{reason:'当前模型无法读取网页截图，已切换为纯结构化文本模式继续执行'}),
    ev(VISION_RUN,8,s,'assistant_delta',{phase:'generating',detail:'整理点赞清单'}),
    ev(VISION_RUN,9,s,'tool_start',{toolName:'browser_snapshot',toolCallId:'vi-snap',detail:'读取页面快照'}),
    ev(VISION_RUN,10,s,'tool_end',{toolName:'browser_snapshot',toolCallId:'vi-snap',status:'succeeded',ok:true}),
    ev(VISION_RUN,11,ids.outId,'artifact_ready',{artifactId:'p25vi-out-art',usage:{promptTokens:300,completionTokens:140,sandboxSeconds:8,modelCalls:2,durationMs:4600,estimatedCostUsdMicros:1300}}),
  ];
}
function abortEvents(ids){
  const s=ids.stepId;
  return [
    ev(ABORT_RUN,1,ids.briefId,'artifact_ready',{}),
    ev(ABORT_RUN,2,s,'node_started',{}),
    ev(ABORT_RUN,3,s,'browser_session_started',{browserSessionId:'p25-aborted-session',currentUrl:'https://www.douyin.com/user/example'}),
    ev(ABORT_RUN,4,s,'assistant_delta',{phase:'analyzing',detail:'先确认页面已加载'}),
    ev(ABORT_RUN,5,s,'tool_start',{toolName:'browser_goto',toolCallId:'ab-goto',detail:'打开 www.douyin.com/user/example'}),
    ev(ABORT_RUN,6,s,'tool_end',{toolName:'browser_goto',toolCallId:'ab-goto',status:'succeeded',ok:true}),
    ev(ABORT_RUN,7,s,'tool_start',{toolName:'browser_click',toolCallId:'ab-click',detail:'点击点赞按钮'}),
    ev(ABORT_RUN,8,s,'node_aborted',{error:'操作员手动中止本次运行',usage:{promptTokens:800,completionTokens:220,sandboxSeconds:8,modelCalls:1,durationMs:8000,estimatedCostUsdMicros:2600}}),
  ];
}
function ensureWorkspace(sql){return sql`insert into workspaces (id,name) values (${WORKSPACE_ID},${'SecondLoop selfhost'}) on conflict (id) do nothing`;}
async function fixtureRunIds(sql){const rows=await sql`select id from runs where workspace_id=${WORKSPACE_ID} and (id in ${sql(RUNS)} or graph_id in ${sql(GRAPHS)})`;return[...new Set([...RUNS,...rows.map(r=>r.id)])];}
async function deleteFixtureRows(sql){const runIds=await fixtureRunIds(sql);for(const runId of runIds){await sql`delete from approvals where run_id=${runId}`;await sql`delete from canvas_events where run_id=${runId}`;await sql`delete from sandbox_results where run_id=${runId}`;await sql`delete from node_executions where run_id=${runId}`;await sql`delete from active_jobs where run_id=${runId}`;await sql`delete from artifacts where run_id=${runId}`;await sql`delete from browser_sessions where run_id=${runId}`;await sql`delete from runs where id=${runId}`;}for(const g of GRAPHS){await sql`delete from workbench_undo where workspace_id=${WORKSPACE_ID} and graph_id=${g}`;await sql`delete from workbench_drafts where workspace_id=${WORKSPACE_ID} and graph_id=${g}`;await sql`delete from workflows where workspace_id=${WORKSPACE_ID} and graph_id=${g}`;}await rm(FIXTURE_STORAGE,{recursive:true,force:true});}
async function writeStorage(){await mkdir(FIXTURE_STORAGE,{recursive:true});await writeFile(join(FIXTURE_STORAGE,'brief.md'),BRIEF_TEXT,'utf8');await writeFile(join(FIXTURE_STORAGE,'out.md'),OUT_TEXT,'utf8');}
async function insertWorkflow(sql,graph,name,positions,rev,updatedAt){const bb=emptyBlackboard();await sql`insert into workflows (workspace_id,graph_id,name,created_at,updated_at) values (${WORKSPACE_ID},${graph.graphId},${name},now(),${updatedAt})`;await sql`insert into workbench_drafts (workspace_id,graph_id,graph,blackboard,positions,revision,undo_seq,updated_at) values (${WORKSPACE_ID},${graph.graphId},${sql.json(graph)},${sql.json(bb)},${sql.json(positions)},${rev},0,now())`;await sql`insert into workbench_undo (workspace_id,graph_id,seq,graph,blackboard,positions,revision,label,created_at) values (${WORKSPACE_ID},${graph.graphId},0,${sql.json(graph)},${sql.json(bb)},${sql.json(positions)},${rev},'create',now())`;}
async function insertRun(sql,runId,graph,createdAt,status){const bb=emptyBlackboard();await sql`insert into runs (id,workspace_id,graph_id,graph_version,graph_snapshot,blackboard_snapshot,start_node_ids,base_run_id,status,created_at,updated_at) values (${runId},${WORKSPACE_ID},${graph.graphId},1,${sql.json(graph)},${sql.json(bb)},null,null,${status},${createdAt},${createdAt})`;}
async function insertEvents(sql,items,baseTs){for(const it of items){await sql`insert into canvas_events (run_id,seq,node_id,attempt,ts,kind,payload) values (${it.runId},${it.seq},${it.nodeId},${it.attempt},${BigInt(baseTs+it.seq*1000)},${it.kind},${sql.json(it.payload)})`;}}
async function insertArtifacts(sql,rows){for(const r of rows){const inputHash=sha(`p25:${r.key}`);await sql`insert into artifacts (id,workspace_id,run_id,node_id,attempt,input_hash,type,summary,storage_uri,size_bytes,manifest_uri,preview_meta,origin,created_at) values (${r.id},${WORKSPACE_ID},${r.runId},${r.nodeId},${r.attempt},${inputHash},${r.type},${r.summary},${r.storageUri},${r.sizeBytes},null,null,${r.origin},now())`;}}

export async function seed(sql){
  await ensureWorkspace(sql);
  await deleteFixtureRows(sql);
  await writeStorage();
  const now=Date.now();
  const specs={[LIVE]:spec(LIVE),[AUTH]:spec(AUTH),[VISION]:spec(VISION),[ABORT]:spec(ABORT)};
  const times={[LIVE]:new Date(now-4*60*1000),[AUTH]:new Date(now-3*60*1000),[VISION]:new Date(now-2*60*1000),[ABORT]:new Date(now-1*60*1000)};
  for(const g of GRAPHS){await insertWorkflow(sql,specs[g].graph,GRAPH_NAMES[g],specs[g].positions,1,times[g]);}
  const deadline=Date.now()+10*60*1000;
  await insertRun(sql,LIVE_RUN,specs[LIVE].graph,times[LIVE],'running');
  await insertEvents(sql,liveEvents(specs[LIVE].ids),times[LIVE].getTime());
  await insertRun(sql,AUTH_RUN,specs[AUTH].graph,times[AUTH],'running');
  await insertEvents(sql,authEvents(specs[AUTH].ids,deadline),times[AUTH].getTime());
  await insertRun(sql,VISION_RUN,specs[VISION].graph,times[VISION],'succeeded');
  await insertEvents(sql,visionEvents(specs[VISION].ids),times[VISION].getTime());
  await insertRun(sql,ABORT_RUN,specs[ABORT].graph,times[ABORT],'aborted');
  await insertEvents(sql,abortEvents(specs[ABORT].ids),times[ABORT].getTime());
  const bb=Buffer.byteLength(BRIEF_TEXT),ob=Buffer.byteLength(OUT_TEXT);
  await insertArtifacts(sql,[
    {id:'p25vi-brief-art',runId:VISION_RUN,nodeId:specs[VISION].ids.briefId,attempt:1,type:'markdown',summary:'任务对象（抖音主页）',storageUri:'sl://local/p25-fixtures/brief.md',sizeBytes:bb,origin:'run',key:'p25vi-brief'},
    {id:'p25vi-out-art',runId:VISION_RUN,nodeId:specs[VISION].ids.outId,attempt:1,type:'markdown',summary:'点赞清单',storageUri:'sl://local/p25-fixtures/out.md',sizeBytes:ob,origin:'run',key:'p25vi-out'},
    {id:'p25ab-brief-art',runId:ABORT_RUN,nodeId:specs[ABORT].ids.briefId,attempt:1,type:'markdown',summary:'任务对象（抖音主页）',storageUri:'sl://local/p25-fixtures/brief.md',sizeBytes:bb,origin:'run',key:'p25ab-brief'},
  ]);
  return {graphs:GRAPHS,runs:RUNS};
}
export async function clean(sql){await deleteFixtureRows(sql);console.log('p25 fixtures cleaned');}

if(import.meta.url===`file://${process.argv[1]}`){
  const sql=postgres(DATABASE_URL,{max:1,onnotice:()=>{}});
  try{
    if(process.argv[2]==='seed'){const r=await seed(sql);console.log('p25 seeded',JSON.stringify(r));}
    else if(process.argv[2]==='clean'){await clean(sql);}
    else{console.log('usage: node /tmp/p25-fixtures.mjs seed|clean');process.exit(1);}
  }catch(e){console.error('p25 fixture failed:',e?.message||e);process.exitCode=1;}
  finally{await sql.end({timeout:5}).catch(()=>{});}
}
