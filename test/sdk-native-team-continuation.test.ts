import assert from "node:assert/strict";
import {readFile} from "node:fs/promises";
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
