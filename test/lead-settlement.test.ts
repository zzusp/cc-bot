import assert from "node:assert/strict";
import test from "node:test";
import {setTimeout as delay} from "node:timers/promises";
import {join} from "node:path";
import {CCApplication} from "../src/application.ts";
import {ChannelGateway,ChannelStore} from "../src/channels/index.ts";
import {TaskLedger} from "../src/ledger/index.ts";
import {parseSettlement,settlementGuide} from "../src/ledger/settlement.ts";
import {fixture,preparedRouterSend} from "./sdk-fixture.ts";


test("Lead settlement waits only for a dependency that prevents remaining work",()=>{
  assert.match(settlementGuide,/Keep a simple collaboration register/);
  assert.match(settlementGuide,/ask that same session directly and continue the assignment/);
  assert.match(settlementGuide,/do not create update\.follow_up, waiting or blocked for an internal session/);
  assert.doesNotMatch(settlementGuide,/goal-review-verdict:/);
  assert.doesNotMatch(settlementGuide,/scope:'round'/);
  assert.doesNotMatch(settlementGuide,/quiet_close/);
  assert.match(settlementGuide,/A person follow-up receipt must be an external assistance receipt/i);
  assert.match(settlementGuide,/Internal collaboration is never a wait condition/i);
});

test("Lead may block while choosing a timed follow-up", () => {
  const parsed = parseSettlement({
    decision: {kind:"blocked",reason:"补充投递没有确认回执"},
    update: {action:"follow_up",plan:{
      kind:"time",trigger:"automatic",condition:"投递记录发生变化",assignee:"Lead",
      nextStep:"检查最新投递回执",checkAt:"2090-01-01T00:00:00Z"
    }}
  });
  assert.equal(parsed?.decision.kind,"blocked");
  assert.equal(parsed?.plan?.kind,"time");
});

test("round-scoped settlement is rejected; Lead returns a task decision", () => {
  const parsed = parseSettlement({decision:{kind:"close",scope:"round",reason:"Only the confirmation round is complete."}});
  assert.equal(parsed,undefined);
  assert.equal(parseSettlement({decision:{kind:"complete",scope:"round",reason:"Invalid parent completion."}}),undefined);
  assert.equal(parseSettlement({decision:{kind:"wait",scope:"round",reason:"Invalid wait scope."},update:{action:"follow_up",plan:{
    kind:"time",trigger:"automatic",condition:"Check again",assignee:"Lead",nextStep:"Check again",checkAt:"2090-01-01T00:00:00Z"
  }}}),undefined);
});

const timer=(checkAt:string)=>({decision:{kind:"wait",reason:"等待核查结果"},update:{action:"follow_up",plan:{
  kind:"time",assignee:"Lead",condition:"核查返回",trigger:"automatic",nextStep:"检查结果",checkAt
}}});
const close={decision:{kind:"quiet_close",reason:"核查已结束，无需再通知"}};
const tool=(id:string,name:string,input:object)=>({type:"tool_use",id:"toolu_"+id,name,input});
const answer=(id:string,input:object)=>tool(id,"StructuredOutput",input);
const requestHasReturnedWorkflow=(body:any)=>body.messages.some((message:any)=>Array.isArray(message.content) && message.content.some((part:any)=>part.type==="tool_result" && part.tool_use_id==="toolu_launch" && JSON.stringify(part.content).includes("verified-leaf")));

for (const mode of ["external-wait","timer","peer","timeout","agent","premature","workflow","repair","exhaust","restart","orphaned-timer","unknown-reply","ordinary-reply","stale-follow-up","stale-quiet-close"]) {
  test("Lead settlement "+mode,{timeout:80000},async t=>{
    let lead="",published=0,repairs=0,received=0,leaf=false;
    let continued="",partial=0,externalChecks=0,endingReviews=0,externalResume=false;
    const gate=Promise.withResolvers<void>();
    const reminder=Promise.withResolvers<void>();
    const firstWorkflowWait=Promise.withResolvers<void>();
    const f=await fixture(t,body=>{
      const sys=JSON.stringify(body.system),last=JSON.stringify(body.messages.at(-1)),all=JSON.stringify(body.messages);
      if ((sys.includes("Review goal integrity, not wording") || body.tools?.some((tool:any)=>tool.name==="StructuredOutput" && tool.input_schema?.properties?.goalStatus))) {
        if(mode==="external-wait") {endingReviews++;assert.match(last,/lastCheck/);}
        return answer("ending-review",{accepted:true,goalStatus:mode==="external-wait"?"waiting":"complete",finalApproved:true,reason:"The fixture verifies the proposed ending."});
      }
      const send=preparedRouterSend(body,"toolu_publish");
      if (send) {lead=send.input.to;return send;}
      if(continued && sys.includes("You are Router") && last.includes("版本已确认") && !last.includes("toolu_publish"))
        return answer("continue"+partial,{action:"work",taskId:continued,instruction:"版本已确认，继续等原求助中缺少的摘要"});
      if(continued && !sys.includes("You are Router")){
        const fixing=last.includes("No delivery receipt for the submitted assistance receiptId") || last.includes("receiptId is not a recorded assistance receipt") || last.includes("receiptId is not an assistance receipt");
        if(fixing) {
          repairs++;
        }
        const receiptId=partial===2 && !fixing ? "other:assistance" : "interrupted:assistance";
        return answer("partial"+partial+repairs,{decision:{kind:"blocked",reason:"原求助只答了一部分"},update:{action:"follow_up",
          plan:{kind:"person",assignee:"alice",receiptId,nextStep:"核对剩余摘要",checkAt:"2090-01-01T00:00:00Z"}}});
      }
      if(mode==="external-wait" && externalResume && sys.includes("You are Router") && last.includes("external publication is available")) {
        return answer("resume-external",{action:"work",taskId:row()!.id,resume:true,instruction:"Verify the new artifact and continue the original task."});
      }
      if(sys.includes("You are Router"))return last.includes("toolu_publish")
        ? answer("published",{action:"ignore"}) : answer("assign",{action:"work",title:"核查记录", outline:{conclusion:"我来看看"},text:"好，我来看看",instruction:"核查记录，完成后安静关闭"});
      if(sys.includes("Control's internal publisher")){
        if(all.includes("toolu_clock"))return {type:"text",text:"sent"};
        published++;
        if(mode==="timeout")return {type:"text",text:"not sent"};
        const notice=tool("clock","SendMessage",{to:lead,message:"ledger-notice",summary:"Ledger notice"});
        return mode==="premature" ? {...notice,wait:reminder.promise} : notice;
      }
      if(sys.includes("independent team member")){
        if(all.includes("toolu_reply"))return {type:"text",text:"sent"};
        leaf=true;
        return {...tool("reply","SendMessage",{to:lead,message:"verified-leaf",summary:"Return evidence"}),wait:gate.promise};
      }
      if(all.includes("leaf-probe")&&!all.includes("核查记录")){
        leaf=true;
        return {type:"text",text:"verified-leaf",wait:gate.promise};
      }
      if(last.includes("verified-leaf") || mode==="workflow" && requestHasReturnedWorkflow(body))return answer("closed",close);
      if(mode==="external-wait" && externalResume){
        assert.match(all,/Original unresolved waiting condition/);
        return answer("resumed-wait",timer(new Date(Date.now()+240000).toISOString()));
      }
      if(mode==="external-wait" && (all.includes("toolu_first") || last.includes("Ledger notice") || last.includes("ledger-notice"))){
        externalChecks++;
        if(externalChecks===1){
          const next=timer(new Date(Date.now()+120000).toISOString());
          return answer("last-external-check",{...next,update:{...next.update,plan:{...next.update.plan,lastCheck:true}}});
        }
        return answer("close-external-wait",{decision:{kind:"quiet_close",waiting:true,reason:"External publication has not progressed."}});
      }
      if(last.includes("ledger-notice:")){
        received++;
        return answer("second",timer(new Date(Date.now()+90000).toISOString()));
      }
      if(mode==="stale-follow-up" && last.includes("Ledger notice"))
        return answer("stale-follow-up",timer(new Date(Date.now()-1000).toISOString()));
      if(mode==="stale-follow-up" && last.includes("previous settlement output was rejected because its follow-up checkAt was not strictly in the future")) {
        repairs++;
        assert.match(last,/Current time:/);
        assert.match(sys,/Compute every new checkAt from the Current time in this turn/i);
        return answer("stale-follow-up-correction",timer(new Date(Date.now()+120000).toISOString()));
      }
      if (mode==="ordinary-reply") {
        if (last.includes("Ledger notice")) {
          assert.match(last,/no confirmed, independently approved final delivery for this round/i);
          assert.match(last,/ordinary reply receipt.*does not satisfy this check/i);
          repairs++;
          return answer("ordinary-reply-closed",close);
        }
        assert.match(sys,/handed it to Router with final:true/);
        assert.match(sys,/latest input only shares information without a new request/);
        const task=row()!, round=task.settlement?.roundId;
        assert.ok(round && task.source);
        ledger.recordReceipt({id:round+":delivery",taskId:task.id,source:task.source,purpose:"reply",outcome:"sent",messageId:"ordinary-reply"});
        return answer("ordinary-reply-complete",{decision:{kind:"complete",reason:"已有普通回复送达回执"}});
      }
      if(mode==="unknown-reply" && (last.includes("No valid settlement") || last.includes("Ledger notice"))){
        assert.ok(last.includes("The stop check did not pass"));
        assert.ok(last.includes("Invalid decision or missing follow_up plan"));
        repairs++;
        return answer("repair-unknown-receipt",timer("2090-01-01T00:00:00Z"));
      }
      if(mode==="restart" && last.includes("No valid settlement")){
        repairs++;
        return answer("resume",{decision:{kind:"blocked",reason:"等待原求助回复"},update:{action:"follow_up",
          plan:{kind:"person",assignee:"alice",receiptId:"interrupted:assistance",nextStep:"读回复",checkAt:"2090-01-01T00:00:00Z"}}});
      }
      if(mode==="orphaned-timer" && (all.includes("toolu_first") || last.includes("Ledger notice") || last.includes("ledger-notice"))){
        received++;
        return answer("new-timer",timer("2090-01-01T00:00:00Z"));
      }
      if(mode==="timer" && (all.includes("toolu_first") || last.includes("Ledger notice") || last.includes("ledger-notice")))return answer("closed",close);
      if(mode==="repair" || mode==="exhaust"){
        if(last.includes("No valid settlement") || last.includes("Ledger notice")){
          repairs++;
          if(mode==="repair")return answer("fixed",close);
        }
        return answer("missing"+repairs,{decision:{kind:"wait",reason:"缺计划"}});
      }
      if(!all.includes("toolu_launch")){
        if(mode==="peer" || mode==="timeout")return tool("launch","SendMessage",{to:sys.match(/cc-member-[a-f0-9-]+-/)![0]+"test",message:"leaf-probe",summary:"Check"});
        if(mode==="agent" || mode==="premature")return tool("launch","Agent",{description:"Check",prompt:"leaf-probe",run_in_background:true});
        if(mode==="workflow")return tool("launch","Workflow",{script:'export const meta={name:"probe",description:"verify"};return await agent("leaf-probe",{label:"check"});'});
      }
      if(mode==="premature")return answer("first",close);
      const first=answer("first",timer(new Date(Date.now()+60000).toISOString()));
      return mode==="workflow" ? {...first,wait:firstWorkflowWait.promise} : first;
    });
    const store=new ChannelStore(join(f.dataDir,"in.sqlite"));
    const db=join(f.dataDir,"tasks.sqlite");
    let ledger=new TaskLedger(db);
    const sends:string[]=[];
    const channels=new ChannelGateway({store,adapters:[{id:"fixture",async send(i){
      sends.push(i.id);return {id:i.id,state:"sent",channel:i.channel,conversationId:i.conversationId,messageId:"sent"};
    }},...(mode==="external-wait"?[{id:"other",async send(){assert.fail("No unrelated external message expected");}}]:[])]});
    let app=new CCApplication({...f,ledger,channels});
    const row=()=>ledger.tasks()[0];
    async function until(check:()=>boolean) {
      for(let n=0;n<350;n++) {if(check())return;await delay(100);}
      assert.fail(JSON.stringify({mode,leaf,published,received,repairs,settlement:row()?.settlement,errors:app.snapshot().events?.filter(e=>e.state==="failed").slice(0,4)}));
    }
    try {
      channels.receive({channel:"fixture",conversationId:"room",messageId:"one",senderId:"requester",kind:"message",revision:"1",occurredAt:Date.now(),text:"核查记录，结束后不用回复。"});
      if(mode==="exhaust" || mode==="timeout")assert.ok(app.setAssistanceFallbackChannel("fixture","operations"));
      const poll=app.poll();
      if(["agent","peer","timeout","workflow","premature"].includes(mode)){
        if(mode==="workflow"){
          // Exercise the observed CI ordering deterministically: the SDK leaf
          // starts before the fixture returns the Lead's first wait decision.
          await until(()=>leaf && !!row()?.sessions.work);
          assert.equal(row()?.followUp,undefined);
          assert.equal(received,0);
          firstWorkflowWait.resolve();
        }
        // A Workflow leaf can start before the Lead records its initial wait.
        // Capture the actual first follow-up before advancing its deadline; otherwise
        // the first wait may be mistaken for the replacement after a ledger notice.
        await until(()=>leaf && !!row()?.sessions.work && (mode==="premature" || !!row()?.followUp));
        const initial=row()!,due=initial.followUp?.plan.checkAt;
        if(mode==="premature"){
          await until(()=>{app.dispatchPatrol();return published>0;});
          assert.equal(row()?.settlement?.decision,undefined);
          assert.equal(row()?.phase,"running");
          reminder.resolve();
          await until(()=>!!row()?.followUp);
        }else if(mode==="timeout"){
          await until(()=>{app.dispatchPatrol(due);return published>0;});
          // The publisher actually ended without a send. Report that outcome;
          // advancing a clock is not evidence of failure.
          await until(()=>sends.length===2);
          app.dispatchPatrol(new Date(Date.parse(due!)+31000).toISOString());
          assert.equal(row()?.followUp?.eventId,initial.followUp?.eventId);
          assert.equal(received,0);
          assert.equal(published,1);
          assert.match(sends[1]!,/^task-blockage:/);
        }else if(mode!=="agent"){
          assert.ok(initial.followUp && due,"the first persisted wait supplies the exact deadline");
          assert.equal(received,0);
          await until(()=>{app.dispatchPatrol(due);return !!row()?.followUp && row()?.followUp?.eventId!==initial.followUp?.eventId;});
          assert.equal(received,1);
          assert.equal(published,1);
        }
        gate.resolve();
        await poll; await app.waitForWork();
        assert.equal(row()?.sessions.work,initial.sessions.work);
      } else {
        await poll; await app.waitForWork();
        if(mode==="unknown-reply"){
          const initial=row()!;
          assert.equal(initial.settlement?.state,"passed");
          await app.close();
          const due=ledger.nextDue(initial.followUp!.plan.checkAt);
          assert.ok(due?.kind==="follow-up");
          const round="interrupted-unknown-reply";
          const receiptId=round+":round-outcome";
          ledger.startDueWork(due,round);
          ledger.record(initial.id,{kind:"link-session",role:"work",sessionId:initial.sessions.work!});
          ledger.recordReceipt({id:receiptId,taskId:initial.id,source:initial.source!,purpose:"reply",outcome:"unknown"});
          assert.equal(ledger.leadResult(initial.id,round,0,"invalid",{decision:{kind:"wait",reason:"missing plan"}}),false);
          assert.equal(row()?.settlement?.attempts,0);
          assert.ok(row()?.settlement?.rejection);
          ledger.close();
          ledger=new TaskLedger(db);
          app=new CCApplication({...f,ledger,channels});
          app.dispatchPatrol();
          app.dispatchPatrol();
          await app.waitForWork();
          assert.equal(repairs,1);
          assert.equal(row()?.sessions.work,initial.sessions.work);
          assert.equal(row()?.followUp?.plan.checkAt,"2090-01-01T00:00:00.000Z");
          assert.equal(row()?.settlement?.state,"passed");
          assert.equal(row()?.phase,"running");
          assert.equal(ledger.receipt(receiptId)?.outcome,"unknown");
          assert.equal(ledger.tasks().length,1);
          assert.equal(sends.length,1);
          return;
        }
        if(mode==="orphaned-timer"){
          const initial=row()!;
          assert.equal(initial.settlement?.state,"passed");
          await app.close();
          const first=ledger.nextDue(initial.followUp!.plan.checkAt);
          assert.ok(first?.kind==="follow-up");
          ledger.startDueWork(first,"unfinished-round");
          ledger.record(initial.id,{kind:"link-session",role:"work",sessionId:initial.sessions.work!});
          const checkAt=new Date(Date.parse(first.dueAt)+60_000).toISOString();
          const plan=timer(checkAt).update.plan;
          ledger.record(initial.id,{kind:"follow-up",plan:{...plan,kind:"time",trigger:"automatic"}});
          const saved=row()!;
          assert.equal(saved.settlement?.state,"open");
          assert.notEqual(saved.followUp?.eventId,saved.settlement?.waitEventId);
          ledger.close();
          ledger=new TaskLedger(db);
          app=new CCApplication({...f,ledger,channels});
          app.dispatchPatrol(new Date(Date.parse(checkAt)-1).toISOString());
          await app.waitForPatrol();
          assert.equal(received,0);
          assert.equal(row()?.followUp?.eventId,saved.followUp?.eventId);
          assert.equal(ledger.nextDue(checkAt)?.id,"follow-up:"+saved.followUp?.eventId);
          app.dispatchPatrol(checkAt);
          app.dispatchPatrol(checkAt);
          await app.waitForPatrol();
          assert.equal(received,1);
          assert.equal(row()?.followUp?.plan.checkAt,"2090-01-01T00:00:00.000Z");
          assert.equal(row()?.sessions.work,initial.sessions.work);
          assert.equal(row()?.settlement?.state,"passed");
          assert.equal(ledger.tasks().length,1);
          app.dispatchPatrol(checkAt);
          await app.waitForPatrol();
          assert.equal(received,1);
          assert.equal(sends.length,1);
          return;
        }
        if(mode==="restart"){
          const task=row()!;
          assert.equal(task.settlement?.state,"passed");
          await app.close();
          // 断电点：下一次检查已经开始，渠道确认了求助，领取补做后尚未启动。
          const notice=ledger.nextDue(task.followUp!.plan.checkAt);
          assert.ok(notice?.kind==="follow-up");
          ledger.startDueWork(notice,"interrupted");
          ledger.record(task.id,{kind:"link-session",role:"work",sessionId:task.sessions.work!});
          ledger.recordReceipt({id:"interrupted:assistance",taskId:task.id,source:task.source!,purpose:"assistance",
            outcome:"sent",messageId:"already-sent",recipientId:"alice",
            assistance:{channel:"fixture",conversationId:"room",nextStep:"读回复",checkAt:"2090-01-01T00:00:00Z"}});
          assert.equal(ledger.checkLead(task.id,"interrupted",0,"claim")?.attempts,1);
          ledger.close();
          ledger=new TaskLedger(db);
          app=new CCApplication({...f,ledger,channels});
          ledger.setModelAvailability("quota");
          await app.poll();app.dispatchPatrol();app.dispatchPatrol();
          assert.equal(repairs,0);
          assert.equal(row()?.settlement?.attempts,1);
          ledger.setModelAvailability("available");
          await app.poll();app.dispatchPatrol();await app.waitForWork();
          assert.equal(row()?.settlement?.state,"passed",JSON.stringify(row()?.settlement));
          assert.equal(row()?.settlement?.attempts,1);
          assert.equal(row()?.sessions.work,task.sessions.work);
          assert.equal(row()?.followUp?.plan.kind,"person");
          assert.equal(repairs,1);
          assert.equal(sends.length,1);
          assert.match(sends[0]!,/:ack$/);
          continued=task.id;
          for(partial of [1,2]){
            const before=row()!;
            channels.receive({channel:"fixture",conversationId:"room",messageId:"partial"+partial,senderId:"requester",
              kind:"message",revision:"1",occurredAt:Date.now(),text:"版本已确认，摘要还没给，接着等。"+partial});
            await app.poll();await app.waitForWork();
            const after=row()!;
            assert.notEqual(after.settlement?.roundId,before.settlement?.roundId);
            assert.equal(after.settlement?.state,"passed",JSON.stringify(after.settlement));
            assert.equal(after.settlement.attempts,partial-1);
            assert.equal(after.id,task.id);
            assert.ok(after.sessions.work);
            assert.equal(after.settlement.rejection,undefined);
            const due=ledger.nextDue("2090-01-01T00:00:00Z");
            assert.equal(due?.id,"follow-up:"+after.followUp?.eventId);
            assert.equal(after.interruption,undefined);
            assert.notEqual(after.followUp?.eventId,before.followUp?.eventId);
            assert.equal(after.followUp?.plan.kind,"person");
            assert.equal(after.followUp.plan.receiptId,"interrupted:assistance");
            assert.equal(ledger.tasks().length,1);
            assert.ok(sends.every(id=>id.endsWith(":ack")));
          }
          return;
        }
        if(mode==="external-wait"){
          const initial=row()!;
          assert.equal(initial.settlement?.state,"passed");
          assert.ok(await app.patrol(initial.followUp!.plan.checkAt));
          await app.waitForWork();
          assert.equal(row()?.followUp?.plan.lastCheck,true);
          const lastPlan=row()!.followUp!.plan;
          assert.ok(await app.patrol(lastPlan.checkAt));
          await app.waitForWork();
          assert.equal(row()?.phase,"closed");
          assert.deepEqual(row()?.closure?.waiting,lastPlan);
          assert.equal(row()?.delivery,undefined);
          assert.equal(row()?.sessions.work,initial.sessions.work);
          assert.equal(externalChecks,2);
          assert.equal(endingReviews,1);
          assert.equal(await app.patrol("2099-01-01T00:00:00Z"),undefined);
          assert.equal(sends.length,1);
          externalResume=true;
          channels.receive({channel:"other",conversationId:"different-room",messageId:"material-progress",senderId:"alice",kind:"message",revision:"1",occurredAt:Date.now(),text:"The external publication is available."});
          await app.poll(); await app.waitForWork();
          assert.equal(row()?.phase,"running");
          assert.equal(row()?.sessions.work,initial.sessions.work);
          assert.equal(row()?.followUp?.plan.lastCheck,undefined);
          assert.ok(ledger.events(initial.id).some(e=>e.kind==="resume"));
          assert.equal(ledger.tasks().length,1);
          assert.equal(sends.length,1);
          return;
        }
        if(mode==="timer"){
          const initial=row()!;
          assert.equal(initial.settlement?.state,"passed");
          assert.ok(initial.followUp);
          const at=initial.followUp.plan.checkAt;
          assert.ok(await app.patrol(at));
          await app.waitForWork();
          assert.equal(initial.sessions.work,row()?.sessions.work);
          assert.equal(await app.patrol(at),undefined);
        }
        if(mode==="stale-follow-up"){
          const initial=row()!;
          assert.equal(initial.settlement?.state,"passed");
          const at=initial.followUp!.plan.checkAt;
          await app.patrol(at);
          await app.waitForWork();
          const current=row()!;
          assert.equal(current.settlement?.rejection,undefined);
          assert.equal(current.settlement?.state,"passed");
          assert.equal(current.interruption,undefined);
          assert.equal(current.followUp?.plan.kind,"time");
          assert.ok(Date.parse(current.followUp!.plan.checkAt)>Date.now());
          assert.equal(repairs,1);
          assert.equal(row()?.phase,"running");
          return;
        }
        if(mode==="stale-quiet-close"){
          const initial=row()!;
          assert.equal(initial.settlement?.state,"passed");
          const checkedFollowUp=initial.followUp!.plan;
          ledger.record(initial.id,{kind:"follow-up",plan:null});
          ledger.record(initial.id,{kind:"settlement",value:{
            ...initial.settlement!, state:"open", attempts:1,
            decision:{kind:"quiet_close",waiting:true,reason:"Review verdict is missing."},
            checkedFollowUp, rejection:"Invalid follow-up or checkAt is not in the future."
          }});
          app.dispatchPatrol(new Date().toISOString());
          await app.waitForWork();
          assert.equal(row()?.settlement?.attempts,1);
          assert.equal(row()?.interruption?.reason,"review-decision-missing");
          assert.equal(row()?.followUp,undefined);
          assert.equal(row()?.phase,"running");
          return;
        }
      }
      const task=row()!;
      assert.equal(task.settlement?.state,mode==="exhaust"?"exhausted":"passed",JSON.stringify({mode,repairs,s:task.settlement,interruption:task.interruption,history:f.requests.slice(-3).map(r=>JSON.stringify(r.messages.at(-1)).slice(-200))}));
      if(mode==="repair"||mode==="exhaust")assert.equal(repairs,mode==="repair"?1:2);
      if(mode==="ordinary-reply"){
        assert.equal(repairs,1);
        assert.equal(task.settlement?.attempts,1);
        assert.equal(task.settlement?.decision?.kind,"quiet_close");
        assert.equal(task.delivery,undefined);
      }
      if(mode!=="exhaust")assert.equal(task.phase,"closed");
      assert.equal(task.followUp,undefined);
      assert.equal(ledger.nextDue("2099-01-01T00:00:00Z")?.kind,mode==="exhaust"?"interruption":undefined);
      assert.equal(ledger.tasks().length,1);
      assert.match(sends[0]!,/:ack$/,"仅 Router 首次接单的回执");
      if(mode==="exhaust"){
        assert.match(sends[1]!,/^task-blockage:/);
        app.dispatchPatrol();
        await app.waitForWork();
        assert.equal(repairs,2);
      }
      assert.equal(sends.length,mode==="exhaust"||mode==="timeout"?2:1,"等待及安静关闭不额外外发");
    }finally{firstWorkflowWait.resolve();reminder.resolve();gate.resolve();await app.close();store.close();ledger.close();}
  });
}
