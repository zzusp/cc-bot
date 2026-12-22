import { resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { ChatGPTAuth } from "./chatgpt-auth.ts";

// Run on the computer where the account holder's browser is running.
const auth = new ChatGPTAuth(resolve(process.env.CC_BOT_DATA_DIR??"data"));
try {
  const [action="login",profile] = process.argv.slice(2);
  if(action==="host")console.log(await auth.hostId());
  else if(action==="proxy")console.log(JSON.stringify({proxyUrl:(await auth.saveProxy(profile??"")).proxyUrl}));
  else if(action==="list")console.log(JSON.stringify(auth.profiles(),null,2));
  else if(action==="models"&&profile)console.log(JSON.stringify(await auth.discover(profile),null,2));
  else if(action==="logout"&&profile)console.log(await auth.signOut(profile));
  else if(action==="login"){
    const {url}=await auth.begin(profile);
    console.log("Open this official authorization page in your browser:\n"+url);
    while(auth.status().pending)await delay(1000);
    const status=auth.status();
    console.log(JSON.stringify({profiles:status.profiles,error:status.error},null,2));
    if(status.error)process.exitCode=1;
  } else {console.error("Usage: npm run chatgpt:login -- [login [profile-id] | host | proxy [url] | list | models <profile-id> | logout <profile-id>]");process.exitCode=2;}
} catch {console.error("ChatGPT connection operation failed.");process.exitCode=1;}
finally{auth.close();}
