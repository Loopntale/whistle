import { randomUUID, createHash } from "node:crypto";
import type { IncomingMessage } from "node:http";
import type { EventEmitter } from "node:events";
import type { Duplex } from "node:stream";
import { WebSocket, WebSocketServer } from "ws";
import { createMeetingCodec, MEETING_TILE_FORMAT } from "../../lib/meeting-wire.ts";
import { sameMeetingPosition, sameMeetingPresence } from "../../lib/meeting-client.ts";
import { TURN_HINT } from "../../lib/workshop.ts";
import { MAX_LIBRARY_SIZE } from "../../lib/content-limits.ts";
import { MEETING_PATH, createMeetingRoom, addMeetingMember, meetingView, meetingPresence,
  publishMeeting, meetingImportScope, moveMeeting, whistleMeeting, meetingWhistleRecipients, whistleForViewer,
  disconnectMeetingMember, leaveMeetingMember, reconcileMeeting, MEETING_RECONNECT_MS, meetingWorld, meetingPartner, type MeetingRoom, type MeetingMessage } from "../../lib/meeting.ts";

export function attachMeetingRelay(server: EventEmitter, options: {cleanupMs?: number; reconnectMs?: number} = {}) {
  type Entry = {room:MeetingRoom; sockets:Map<string,WebSocket>; touched:number; queue:Promise<void>; pendingPresence:Set<string>};
  const rooms = new Map<string, Entry>();
  let closing: Promise<void> | undefined;
  const getRoom = (key:string) => {
    let entry = rooms.get(key);
    if (!entry) { entry = {room:createMeetingRoom(undefined,options.reconnectMs),sockets:new Map(),touched:Date.now(),queue:Promise.resolve(),pendingPresence:new Set()};rooms.set(key,entry); }
    return entry;
  };
  const wss = new WebSocketServer({ noServer: true, maxPayload: 16*1024*1024,
    perMessageDeflate: {serverNoContextTakeover:true, clientNoContextTakeover:true, threshold:1024, zlibDeflateOptions:{level:1}} });
  const codecs = new WeakMap<WebSocket, ReturnType<typeof createMeetingCodec>>();
  const send = (socket: WebSocket, message: MeetingMessage) => {
    if (socket.readyState !== WebSocket.OPEN) return;
    if (socket.bufferedAmount > 32*1024*1024) { socket.terminate(); return; }
    const codec = codecs.get(socket)!;
    try { for (const frame of codec.encode(message)) socket.send(frame); }
    catch { socket.close(1009, "Material cache full"); }
  };
  type Delivered = {world: ReturnType<typeof meetingWorld>; pairId?: string; reset: number; materials: number; received: number; ready: boolean; end?: number; importScope?: string};
  const delivered = new WeakMap<WebSocket, Delivered>();
  const lastPresence = new WeakMap<WebSocket, ReturnType<typeof meetingPresence>>();
  const broadcast = (entry: Entry, state: boolean, recipients:Iterable<string> = entry.sockets.keys()) => {
    if(state)entry.pendingPresence.clear();
    for (const id of recipients) {
      const socket = entry.sockets.get(id);
      if(!socket)continue;
      const presence = meetingPresence(entry.room, id);
      if (state) {
        const member = entry.room.members.get(id)!;
        const current = {world: meetingWorld(entry.room,id), pairId: entry.room.turns.find(pair=>pair.members.includes(id))?.id, reset: member.reset.id,
          materials: member.materialRevision, received: member.received.size, ready: member.ready, end: presence.turn?.endsAt, importScope:meetingImportScope(entry.room,id)};
        const last = delivered.get(socket);
        if (!last || current.world !== last.world || current.pairId !== last.pairId || current.reset !== last.reset ||
            current.materials !== last.materials || current.received !== last.received || current.ready !== last.ready || current.end !== last.end || current.importScope !== last.importScope) {
          send(socket, {type:"state", view:meetingView(entry.room,id), presence});
          delivered.set(socket,current);
          lastPresence.set(socket,presence);
          continue;
        }
      }
      const previous = lastPresence.get(socket);
      if (previous && sameMeetingPresence(previous,presence) && presence.peers.every((peer,i) => {
        const before = previous.peers[i].player;
        return peer.player && before ? sameMeetingPosition(peer.player,before) : peer.player === before;
      })) continue;
      send(socket,{type:"presence",presence});
      lastPresence.set(socket,presence);
    }
  };
  const upgrade = (request: IncomingMessage, socket: Duplex, head: Buffer) => {
    const url = new URL(request.url || "/", "http://localhost");
    if (url.pathname !== MEETING_PATH) return;
    const key = url.searchParams.get("room"), requested = url.searchParams.get("id"), token = url.searchParams.get("token");
    if (!key || key.length > 100 || !token || !/^[a-zA-Z0-9-]{16,100}$/.test(token) || (!rooms.has(key) && rooms.size >= 32)) {
      socket.write("HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n"); socket.destroy(); return;
    }
    const entry = getRoom(key);
    if (closing || socket.destroyed) { socket.destroy(); return; }
    wss.handleUpgrade(request, socket, head, ws => {
      codecs.set(ws, createMeetingCodec(url.searchParams.get("tiles") === MEETING_TILE_FORMAT));
      const id = requested && /^[a-zA-Z0-9-]{8,80}$/.test(requested) ? requested : randomUUID();
      const resumeKey = createHash("sha256").update(token).digest("hex");
      reconcileMeeting(entry.room,Date.now(),options.reconnectMs);
      const existing = entry.room.members.get(id);
      if (url.searchParams.get("resume") === "1" && !existing) {
        ws.close(4003,"Round ended"); return;
      }
      if (existing?.resumeKey && existing.resumeKey !== resumeKey) {
        send(ws,{type:"error",message:"이 세계의 접속 정보를 확인할 수 없습니다."});ws.close(1008);return;
      }
      try { addMeetingMember(entry.room, id, Date.now(), true, options.reconnectMs).resumeKey = resumeKey; }
      catch (error) { send(ws, { type: "error", message: (error as Error).message }); ws.close(1008); return; }
      const previous = entry.sockets.get(id);
      entry.sockets.set(id, ws); entry.touched = Date.now();
      previous?.close(4001, "Session resumed elsewhere");
      entry.queue = entry.queue.then(() => { broadcast(entry,true); });
      let alive = true, frameStart = Date.now(), messages = 0;
      ws.on("pong", () => { alive = true; });
      ws.on("error", () => ws.terminate());
      const heartbeat = setInterval(() => { if (!alive) ws.terminate(); else { alive = false; ws.ping(); } }, 15_000);
      heartbeat.unref();
      ws.on("message", (data, binary) => {
        if (entry.sockets.get(id) !== ws || closing) return;
        if (binary) { ws.close(1003); return; }
        if (Date.now() - frameStart > 1000) { frameStart = Date.now(); messages = 0; }
        if (++messages > 1024) { ws.close(1008, "Too many messages"); return; }
        entry.queue = entry.queue.then(() => {
        if (entry.sockets.get(id) !== ws) return;
        const revision = entry.room.revision;
        try {
          const message = codecs.get(ws)!.decode<Record<string, any>>(data.toString());
          if (!message || typeof message !== "object") return;
          entry.touched = Date.now();
          let changed = false;
          if(message.type === "leave") {
            entry.sockets.delete(id);leaveMeetingMember(entry.room,id);
            if(!entry.room.members.size && rooms.get(key)===entry)rooms.delete(key);
            broadcast(entry,true);ws.close(4002,"World restarted");return;
          }
          if (message.type === "import") {
            const now = Date.now();
            const reconciled = reconcileMeeting(entry.room,now,options.reconnectMs);
            if (typeof message.scope !== "string" || meetingImportScope(entry.room,id) !== message.scope) {
              send(ws,{type:"import-result",accepted:false});
              if (reconciled) broadcast(entry,true);
              return;
            }
            try {
              publishMeeting(entry.room,id,message.world,[],false,true,now,"import");
            } catch (error) {
              send(ws,{type:"import-result",accepted:false,error:(error as Error).message});
              if (reconciled) broadcast(entry,true);
              return;
            }
            send(ws,{type:"import-result",accepted:true});
            broadcast(entry,true);
            return;
          }
          if(message.type === "publish") {
            const creation = message.creation;
            const batch = message.creations;
            const source = typeof batch?.pairId === "string" && Array.isArray(batch.assets) ?
              {pairId:batch.pairId,assets:batch.assets.slice(0,MAX_LIBRARY_SIZE).filter((id:unknown)=>typeof id==="string")} :
              creation === undefined ? "edit" :
              typeof creation?.asset === "string" && typeof creation?.partner === "string" ? {asset:creation.asset,partner:creation.partner} : null;
            changed=publishMeeting(entry.room,id,message.world,
              Array.isArray(message.received) ? message.received.filter((v: unknown) => typeof v === "string").slice(-10000) : [],false,true,Date.now(),source);
          }
          else if (message.type === "whistle") {
            const whistle = whistleMeeting(entry.room, id);
            if (whistle) for (const peer of meetingWhistleRecipients(entry.room,id)) {
              const target = entry.sockets.get(peer);
              const projected=whistleForViewer(entry.room,whistle,peer);
              if (target && projected && entry.room.members.get(peer)?.playing) send(target, {type:"whistle",whistle:projected});
            }
            return;
          }
          else if (message.type === "position" && message.player && typeof message.playing === "boolean" &&
            typeof message.player.grounded === "boolean" && (message.player.pitch === undefined || Number.isFinite(message.player.pitch))) {
            const member = entry.room.members.get(id)!;
            const previousPlayer = member.player, wasPlaying = member.playing;
            changed = moveMeeting(entry.room, id, message.player, message.playing, message.resetId ?? 0);
            if(changed)broadcast(entry,true);
            else if(member.player !== previousPlayer) {
              if(member.playing !== wasPlaying) {
                for(const peer of entry.sockets.keys())entry.pendingPresence.add(peer);
              } else {
                entry.pendingPresence.add(id);
                const partner = meetingPartner(entry.room,id);
                if(partner && entry.room.links.some(([from,to]) => from === id && to === partner || from === partner && to === id))
                  entry.pendingPresence.add(partner);
              }
            }
            return;
          }
          if (changed) broadcast(entry,true);
        } catch (error) {
          const message = error instanceof Error ? error.message : "연결 데이터를 저장하지 못했습니다.";
          const rejected = message === TURN_HINT;
          send(ws, { type: "error", message, ...(rejected ? {world:entry.room.members.get(id)!.document} : {}) });
          if(rejected || entry.room.revision!==revision)broadcast(entry,true);
        }
        });
      });
      ws.on("close", () => {
        clearInterval(heartbeat);
        if (entry.sockets.get(id) !== ws) return;
        entry.sockets.delete(id);
        disconnectMeetingMember(entry.room,id);entry.touched=Date.now();
        entry.queue=entry.queue.then(()=>{
          if(entry.sockets.has(id))return;
          broadcast(entry,true);
        }).catch(()=>{});
      });
    });
  };
  server.on("upgrade", upgrade);
  const presenceTick=setInterval(()=>{
    for(const entry of rooms.values())if(entry.pendingPresence.size) {
      broadcast(entry,false,entry.pendingPresence);
      entry.pendingPresence.clear();
    }
  },80);
  presenceTick.unref();
  const cleanup = setInterval(() => {
    for(const [key,entry] of rooms) {
      if (!entry.sockets.size) {
        if (Date.now()-entry.touched >= (options.reconnectMs ?? MEETING_RECONNECT_MS)) rooms.delete(key);
        continue;
      }
      entry.queue=entry.queue.then(()=>{
        if(reconcileMeeting(entry.room,Date.now(),options.reconnectMs))broadcast(entry,true);
      }).catch(()=>{});
    }
  }, options.cleanupMs ?? 1_000);
  cleanup.unref();
  const close = () => {
    if (closing) return closing;
    clearInterval(cleanup);clearInterval(presenceTick); server.off("upgrade", upgrade); server.off("close", close);
    for (const ws of wss.clients) ws.terminate(); wss.close();
    closing = Promise.all([...rooms.values()].map(entry => entry.queue)).then(() => { rooms.clear(); });
    return closing;
  };
  server.once("close", close);
  return { close };
}
