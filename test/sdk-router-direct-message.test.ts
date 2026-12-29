import assert from "node:assert/strict";
import test from "node:test";
import {join} from "node:path";
import {fileURLToPath} from "node:url";
import {fixture} from "./sdk-fixture.ts";
import {CCApplication} from "../src/application.ts";
import {ChannelGateway, ChannelStore} from "../src/channels/index.ts";
import {startChannelLookup} from "../src/channels/lookup.ts";
import {TaskLedger} from "../src/ledger/index.ts";

test("Router sends an ordinary private message through native Contact and the live adapter without a task", {timeout:45000}, async t => {
  const target={channel:"private-fixture",conversationId:"private-alice",recipientId:"peer-alice"};
  const operator=fileURLToPath(new URL("../src/operators/channels.ts",import.meta.url)).replaceAll("\\","/");
  const text="Hello Alice!";
  let lookedUp=0;
  const f=await fixture(t,(req,i)=>{
    const system=JSON.stringify(req.system), last=JSON.stringify(req.messages.at(-1));
    if (system.includes("You are the temporary Contact session")) {
      if(last.includes("toolu_direct_lookup")) {
        assert.match(last, /private-alice/);
        return {type:"tool_use",name:"StructuredOutput",id:"toolu_contact_resolved",input:{status:"resolved",recipientName:"Alice",...target}};
      }
      assert.match(last,/Alice/);
      return {type:"tool_use",name:"Bash",id:"toolu_direct_lookup",input:{command:"node "+JSON.stringify(operator)+" lookup private-fixture Alice",description:"Look up the selected person"}};
    }
    assert.match(system,/You are Router/);
    assert.match(system,/Do not create a task merely to transmit a message/);
    assert.ok(req.tools.some((x:any)=>x.name==="StructuredOutput"&&x.input_schema?.properties?.replyRecipient));
    return {type:"tool_use",name:"StructuredOutput",id:"toolu_direct_"+i,input:{action:"reply",outline:{conclusion:text},text,replyRecipient:{name:"Alice",channelId:"private-fixture"}}};
  });
  const store=new ChannelStore(join(f.dataDir,"channels.sqlite")),ledger=new TaskLedger(join(f.dataDir,"tasks.sqlite"));
  const sent:{channel:string;conversationId:string;text:string;id:string;replyTo?:string}[]=[];
  const channels=new ChannelGateway({store,adapters:[
    {id:"fixture",async send(){assert.fail("Do not send the private message to the originating group");}},
    {id:"private-fixture",async resolveDirectAssistanceRecipient(name){assert.equal(name,"Alice");lookedUp++;return target;},
      async send(i){sent.push(i);return {id:i.id,channel:i.channel,conversationId:i.conversationId,state:"sent",messageId:"real-test-provider-message"};}}
  ]});
  const lookup=await startChannelLookup(f.dataDir,channels);
  const app=new CCApplication({...f,ledger,channels});
  try{
    channels.receive({channel:"fixture",conversationId:"group",messageId:"greeting-request",senderId:"operator",text:"Say hello to Alice privately.",kind:"message",revision:"1",occurredAt:Date.now()});
    await app.poll();await app.waitForWork();
    assert.equal(lookedUp,1);
    assert.equal(sent.length,1);
    assert.equal(sent[0]?.conversationId,target.conversationId);
    assert.equal(sent[0]?.text,text);
    assert.equal(sent[0]?.replyTo,undefined,"never quote the source group's request in another conversation");
    assert.equal(store.receipt(sent[0]!.id)?.messageId,"real-test-provider-message");
    assert.equal(ledger.tasks().length,0);
    assert.ok(!f.requests.some(r=>/You are (Work|Goal Review)/.test(JSON.stringify(r.system))));
  }finally{await app.close();await lookup.close();store.close();ledger.close();}
});
