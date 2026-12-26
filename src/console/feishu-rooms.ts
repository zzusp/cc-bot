import type { FeishuChannel } from "../channels/feishu.ts";
import { validRoom, type FeishuRoom } from "../channels/feishu-subscriptions.ts";
import { revisionOf, webError, type WebRequest } from "./web.ts";

export const feishuVersion = (room: FeishuRoom, pausedAt?:number) => revisionOf(JSON.stringify(pausedAt ? [room,pausedAt] : room));
const detail = (room: FeishuRoom) => ({...room, version: feishuVersion(room), writesEditable: true});
const directoryFailed = () => webError(400,"FEISHU_DIRECTORY_FAILED");
const lookupFailed = () => webError(400, "FEISHU_CHAT_LOOKUP_FAILED");

export async function configureFeishu(request: WebRequest, adapter: FeishuChannel | undefined,
  reserved: (channelId: string) => boolean) {
  if (!adapter?.rooms) return webError(409, "FEISHU_UNAVAILABLE");
  const config = adapter.rooms;
  const id = request.path.split("/")[3];
  if ((id === "groups" || id === "people") && request.method === "POST") {
    const {query} = await request.body();
    if (typeof query !== "string" || !query.trim() || query.length > 128) return webError(400, "FEISHU_INVALID");
    if (id === "people") {
      const people = await adapter.searchEmployees(query).catch(directoryFailed);
      return {value:{items:people.map(person => ({...person,bound:adapter.subscribed(adapter.peerConversation(person.id) ?? person.id)}))}};
    }
    const results = await adapter.searchGroups(query.trim()).catch(lookupFailed);
    return {value:{items:results.map(group => ({...group, bound:adapter.subscribed(group.id)}))}};
  }
  const current = () => config.rows().find(row => row.channelId === id);
  if (id && request.method === "GET") return {value: detail(current() ?? webError(404, "FEISHU_NOT_FOUND"))};
  const create = !id && request.method === "POST";
  if (!create && !(id && request.method === "PATCH")) return webError(400, "INVALID_REQUEST");
  const input = await request.body();
  const { target, targetKind, conversationType, writesAuthorized = false, name = "" } = input;
  if (typeof name !== "string" || typeof writesAuthorized !== "boolean" || typeof target !== "string" ||
      !target.trim() || target.length > 512 || (targetKind !== "id" && targetKind !== "name") ||
      (conversationType !== "chat-room" && conversationType !== "chat")) return webError(400, "FEISHU_INVALID");
  let row: FeishuRoom;
  let changed: boolean;
  if (create) {
    if (writesAuthorized) return webError(400, "FEISHU_INVALID");
    let conversationId = target.trim();
    let contact: {id:string; name:string} | undefined;
    if (conversationType === "chat" && (targetKind === "name" || conversationId.startsWith("ou_"))) {
      const query = targetKind === "name" ? conversationId : input.contactName;
      if (typeof query !== "string" || !query.trim() || query.length > 128) return webError(400,"FEISHU_INVALID");
      const matches = (await adapter.searchEmployees(query).catch(directoryFailed))
        .filter(person => targetKind === "name" || person.id === conversationId);
      if (matches.length !== 1) return webError(400, "FEISHU_PERSON_AMBIGUOUS");
      contact = matches[0]!;
      conversationId = adapter.peerConversation(contact.id) ?? contact.id;
    } else if (targetKind === "name") {
      const matches = (await adapter.searchGroups(conversationId).catch(lookupFailed)).filter(g => g.name === conversationId);
      if (matches.length !== 1) return webError(400, "FEISHU_NAME_AMBIGUOUS");
      conversationId = matches[0]!.id;
    }
    if (!contact && !/^oc_[\w-]+$/.test(conversationId)) return webError(400, "FEISHU_CHAT_ID_INVALID");
    const archived = config.bindings().find(r => r.removed && r.conversationId === conversationId);
    const channelId = input.channelId ?? archived?.channelId ?? "feishu-" + conversationId;
    if (typeof channelId !== "string") return webError(400, "FEISHU_INVALID");
    row = {channelId, conversationId, target:target.trim(), targetKind, conversationType, name:name.trim(), writesAuthorized:false};
    const peerId = conversationType === "chat" ? contact?.id ?? adapter.peerId(conversationId) : undefined;
    if (peerId) row.peerId = peerId;
    if (archived?.chatId) row.chatId = archived.chatId;
    if (!validRoom(row)) return webError(400, "FEISHU_INVALID");
    const actual = contact && conversationId === contact.id ? {type:"chat", name:contact.name}
      : await adapter.chatInfo(conversationId).catch(lookupFailed);
    if (actual?.type !== conversationType) return webError(400, "FEISHU_TYPE_MISMATCH");
    // Recheck after the remote lookup. A concurrent save may have won the race.
    const prior = config.rows().find(r => r.conversationId === conversationId);
    changed = !prior;
    if (prior && prior.channelId === row.channelId && prior.target === row.target && prior.targetKind === targetKind &&
        prior.conversationType === conversationType && prior.name === row.name) {
      row = prior;
    } else {
      if (adapter.subscribed(conversationId) || config.rows().some(r => r.chatId === conversationId)) return webError(409, "FEISHU_TARGET_EXISTS");
      if (reserved(channelId) || config.bindings().some(r => r.channelId === channelId && r !== archived) ||
          archived && archived.channelId !== channelId) return webError(409, "FEISHU_EXISTS");
      if (row.peerId && config.bindings().some(r => r !== archived && r.peerId === row.peerId))
        return webError(409, "FEISHU_TARGET_EXISTS");
      row.subscribedAt = Math.max(Date.now(), (archived?.subscribedAt ?? 0)+1);
      if (contact || actual.name) row.resolvedName = contact?.name ?? actual.name;
    }
  } else {
    const prior = current() ?? webError(404, "FEISHU_NOT_FOUND");
    if (input.expectedVersion !== feishuVersion(prior)) return webError(409, "FEISHU_VERSION_CONFLICT");
    if (target !== prior.target || targetKind !== prior.targetKind || conversationType !== prior.conversationType)
      return webError(400, "FEISHU_INVALID");
    row = {...prior, name:name.trim(), writesAuthorized};
    changed = prior.name !== row.name || prior.writesAuthorized !== writesAuthorized;
    if (!validRoom(row)) return webError(400, "FEISHU_INVALID");
  }
  const savedVersion = feishuVersion(row);
  if (changed) config.save(row);
  return {status:create && changed ? 201 : 200, value:{ok:true, changed, liveApplied:true, restartRequired:false, detail:detail(row),
    channel:{channelId:row.channelId, type:"feishu", enabled:true, savedVersion, runningVersion:savedVersion,
      liveApplied:true, restartRequired:false}}};
}
