import assert from "node:assert/strict";
import {readFile} from "node:fs/promises";
import {readFileSync} from "node:fs";
import {join} from "node:path";
import test from "node:test";
import {fixture} from "./sdk-fixture.ts";
import {openRoleRunner} from "../src/role-runner.ts";

test("native named Team member resumes its original conversation when the Lead starts another turn",{timeout:90000},async t=>{
 const name="cc-team-resume-"+process.pid;
 let address="",secondHistory=false;
 const send=(id:string,to:string,message:string)=>({type:"tool_use",id,name:"SendMessage",input:{to,message,summary:"Return evidence"}});
 const f=await fixture(t,body=>{
  const sys=JSON.stringify(body.system),history=JSON.stringify(body.messages);
  if(sys.includes("independent team member")){
   const second=history.includes("Check updated record");
   if(second){assert.match(history,/Check original record/);assert.match(history,/Original evidence 27/);secondHistory=true;}
   const id=second?"toolu_team_evidence_2":"toolu_team_evidence_1";
   if(history.includes(id))return {type:"text",text:"Evidence returned."};
   return send(id,name,second?"Updated evidence 31":"Original evidence 27");
  }
  const prefix=sys.match(/cc-member-[a-f0-9-]+-/)?.[0];assert.ok(prefix);
  const second=history.includes("Continue after external update");
  if(!address)address=prefix+"goal-review";
  assert.equal(prefix+"goal-review",address,"logical teammate name persists across Lead turns");
  if(history.includes(second?"Updated evidence 31":"Original evidence 27"))return {type:"text",text:second?"Updated finding 31":"Original finding 27"};
  const id=second?"toolu_team_ask_2":"toolu_team_ask_1";
  if(history.includes(id))return {type:"text",text:"Waiting for evidence."};
  return send(id,address,second?"Check updated record":"Check original record");
 });
 let runner=openRoleRunner({...f,role:"work",teamLead:true,sessionName:name});
 try{
  const first=await runner.run({objective:"Independent review",message:"Start original assignment"});
  assert.equal(first.text,"Original finding 27");
  const identity=join(f.dataDir,"team-sessions",address.slice(0,-"goal-review".length),address+".json");
  const member=JSON.parse(await readFile(identity,"utf8"));assert.ok(member);
  await runner.close();
  runner=openRoleRunner({...f,role:"work",teamLead:true,sessionName:name,resume:first.sessionId});
  const second=await runner.run({objective:"Independent second review",message:"Continue after external update"});
  assert.equal(second.text,"Updated finding 31");assert.equal(second.sessionId,first.sessionId);
  assert.equal(JSON.parse(await readFile(identity,"utf8")),member);assert.ok(secondHistory);
 }finally{await runner.close();}
});

test("failed native Team process informs the live Lead and resumes the same member on request",{timeout:90000},async t=>{
 const name="cc-team-failure-"+process.pid;
 let address="",failed=false,resumed=false,leadCalls=0,originalMember:string|undefined;
 const send=(id:string,to:string,message:string)=>({type:"tool_use",id,name:"SendMessage",input:{to,message,summary:"Return evidence"}});
 const f=await fixture(t,body=>{
  const sys=JSON.stringify(body.system),history=JSON.stringify(body.messages);
  if(sys.includes("independent team member")){
   if(!history.includes("Resume interrupted assignment")){failed=true;return {apiError:"Synthetic member provider failure"};}
   if(history.includes("Resume interrupted assignment")){
    assert.match(history,/Check original record/);resumed=true;
    if(history.includes("toolu_team_recovered"))return {type:"text",text:"Evidence returned."};
    return send("toolu_team_recovered",name,"Recovered evidence 47");
   }
   return {type:"text",text:"Waiting for original Lead."};
  }
  leadCalls++;
  const prefix=sys.match(/cc-member-[a-f0-9-]+-/)?.[0];assert.ok(prefix);address=prefix+"goal-review";
  if(history.includes("Recovered evidence 47"))return {type:"text",text:"Verified result 47"};
  if(history.includes("disconnected before its outstanding result was received")&&!history.includes("toolu_team_retry")) {
   originalMember=JSON.parse(readFileSync(join(f.dataDir,"team-sessions",prefix,address+".json"),"utf8"));
   return send("toolu_team_retry",address,"Resume interrupted assignment");
  }
  if(!history.includes("toolu_team_original"))return send("toolu_team_original",address,"Check original record");
  return {type:"text",text:"Continue independent work while waiting."};
 });
 const runner=openRoleRunner({...f,role:"work",teamLead:true,sessionName:name});
 try{
  const result=await runner.run({objective:"Verify original evidence after teammate failure",message:"Perform the independent review and recover if needed"});
  assert.equal(result.text,"Verified result 47");assert.ok(failed&&resumed&&leadCalls>=3);
  const identity=join(f.dataDir,"team-sessions",address.slice(0,-"goal-review".length),address+".json");
  const member=JSON.parse(await readFile(identity,"utf8"));assert.ok(originalMember);assert.equal(member,originalMember);
 }finally{await runner.close();}
});
