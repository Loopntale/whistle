import { useCallback, useEffect, useRef, useState } from "react";
import { localMeetingView, retireOfflineMeetingFootings, type MeetingCreations, type MeetingMessage, type MeetingPresence, type MeetingPosition, type MeetingWhistle } from "@/lib/meeting";
import { createMeetingCodec, MEETING_TILE_FORMAT } from "@/lib/meeting-wire";
import type { MeetingIdentity } from "@/lib/browser-world";
import type { World } from "@/lib/world";
import { meetingSocketURL, sameMeetingPosition, sameMeetingPresence, resumeMeetingPosition } from "@/lib/meeting-client";
import { TURN_HINT } from "@/lib/workshop";
import { MeetingTrail } from "@/lib/meeting-trail";

const createId = () => Array.from(crypto.getRandomValues(new Uint8Array(16)), byte => byte.toString(16).padStart(2,"0")).join("");
export const newMeetingIdentity = (): MeetingIdentity => ({ id: createId(), token: createId() });

export function useMeetingRoom(key: string, savedWorld?: World) {
  const [session,setSession]=useState<MeetingIdentity | null>(null);
  const enabled = session !== null;
  const [documentId]=useState(()=>{
    if (savedWorld) return "solo";
    const fallback=createId();
    try {
      const id=sessionStorage.getItem("whistle.document.tab") || sessionStorage.getItem(`whistle.meeting.${key}.id`) || fallback;
      sessionStorage.setItem("whistle.document.tab",id);return id;
    } catch {return fallback;}
  });
  const [view, setView] = useState(()=>localMeetingView(documentId, savedWorld));
  const [presence, setPresence] = useState<MeetingPresence>({ peers: [], canWhistle: false });
  const [status, setStatus] = useState<"connecting" | "online" | "offline">("offline");
  const [error, setError] = useState("");
  const [rejected, setRejected] = useState<{world: World; revision: number} | null>(null);
  const [turnClock, setTurnClock] = useState({ server: Date.now(), local: performance.now() });
  const [peerTrail] = useState(() => new MeetingTrail());
  const socket = useRef<WebSocket | null>(null);
  const online = useRef(false);
  const resume = useRef(false);
  const [expired, setExpired] = useState(false);
  const lastPosition = useRef<MeetingPosition | null>(null);
  const lastSent = useRef<{ player: MeetingPosition; playing: boolean; reset: number } | null>(null);
  const lastPresence = useRef<MeetingPresence | null>(null);
  const codec = useRef<ReturnType<typeof createMeetingCodec> | null>(null);
  const pendingImport = useRef<{scope:string; resolve:(result: boolean | string) => void} | null>(null);
  const offlineImport = useRef<string | null>(null);
  const importKey = `whistle.meeting.${key}.offline-import`;
  const creationsKey = `whistle.meeting.${key}.creations`;
  const pendingCreations = useRef<MeetingCreations | null>(null);
  const rememberCreations = useCallback((batch:MeetingCreations | null) => {
    pendingCreations.current = batch;
    try {
      if (batch) sessionStorage.setItem(creationsKey,JSON.stringify(batch));
      else sessionStorage.removeItem(creationsKey);
    } catch { /* In-memory retries still work when storage is unavailable. */ }
  },[creationsKey]);
  const rememberOfflineImport = useCallback((scope: string | null) => {
    offlineImport.current = scope;
    try {
      if (scope) sessionStorage.setItem(importKey, scope);
      else sessionStorage.removeItem(importKey);
    } catch { /* Keep the marker in memory if browser storage is unavailable. */ }
  },[importKey]);
  const [importing,setImporting] = useState(false);
  const finishImport = useCallback((result: boolean | string) => {
    if (!pendingImport.current) return;
    pendingImport.current.resolve(result);
    pendingImport.current=null;
    setImporting(false);
  },[]);
  const resetId = useRef(0);
  const listeners = useRef(new Set<(event: MeetingWhistle) => void>());
  useEffect(() => {
    if (!session) return;
    let stopped = false, delay = 1000;
    let partner: string | undefined;
    let retry: ReturnType<typeof setTimeout> | undefined, connecting: ReturnType<typeof setTimeout> | undefined;
    const {id,token}=session;
    const connect = () => {
      if (stopped) return;
      setStatus("connecting");
      let ws: WebSocket;
      try {
        const url = meetingSocketURL(new URL(location.href), import.meta.env.VITE_MEETING_SERVER_URL);
        url.searchParams.set("room", key); url.searchParams.set("id", id); url.searchParams.set("token",token);
        url.searchParams.set("tiles", MEETING_TILE_FORMAT);
        if (resume.current) url.searchParams.set("resume","1");
        ws = new WebSocket(url);
      } catch {
        setStatus("offline");setError("연결 서버 주소를 확인해 주세요.");return;
      }
      socket.current = ws;
      partner = undefined;
      lastSent.current = null;
      lastPresence.current = null;
      connecting = setTimeout(() => ws.close(), 15_000);
      const connectionCodec = createMeetingCodec();
      codec.current = connectionCodec;
      ws.onmessage = event => {
        if (stopped || socket.current !== ws) return;
        let message: MeetingMessage | null;
        try { message = connectionCodec.decode<MeetingMessage>(event.data); }
        catch (error) { setError((error as Error).message); return; }
        if (!message) return;
        if (message.type === "import-result") {
          if (message.accepted) rememberCreations(null);
          if (message.accepted && offlineImport.current === pendingImport.current?.scope) rememberOfflineImport(null);
          finishImport(message.error ?? message.accepted);
          return;
        }
        if (message.type === "error") {
          const world = message.world;
          if (world) setRejected(previous => ({world,revision:(previous?.revision ?? 0)+1}));
          else if (message.message !== TURN_HINT) setError(message.message);
          return;
        }
        if (message.type === "whistle") { listeners.current.forEach(listener => listener(message.whistle)); return; }
        if (message.type === "state") {
          partner = message.view.recipients[0];
          const batch = pendingCreations.current, pairId = message.view.pairId;
          if (batch && pairId) {
            const confirmed = new Set(message.view.confirmedCreations);
            const remaining = pairId === batch.pairId ? batch.assets.filter(id=>!confirmed.has(id)) : [];
            if (remaining.length !== batch.assets.length) rememberCreations(remaining.length ? {pairId,assets:remaining} : null);
          }
        }
        peerTrail.receive(message.presence, id, partner, performance.now());
        resume.current=true;
        online.current=true;
        setStatus("online");
        const previous = lastPresence.current;
        lastPresence.current = message.presence;
        if (!previous || !sameMeetingPresence(previous, message.presence)) setPresence(message.presence);
        if(message.presence.turn && (!previous || previous.turn?.owner !== message.presence.turn.owner || previous.turn?.endsAt !== message.presence.turn.endsAt))
          setTurnClock({server:message.presence.turn.serverNow,local:performance.now()});
        if (message.type === "state") {
          clearTimeout(connecting);
          delay = 1000;
          if (!previous) message.view = resumeMeetingPosition(message.view, lastPosition.current);
          lastSent.current = null;
          if (resetId.current !== message.view.reset.id) lastPosition.current = message.view.reset.player;
          resetId.current = message.view.reset.id;
          setError("");
          setView(message.view);
        }
      };
      ws.onclose = event => {
        clearTimeout(connecting);
        if (stopped || socket.current !== ws) return;
        if (pendingImport.current) {
          rememberOfflineImport(pendingImport.current.scope);
          rememberCreations(null);
        }
        finishImport(true);
        peerTrail.clear();
        online.current=false;
        lastPresence.current=null;
        setPresence({peers:[],canWhistle:false});
        setView(current=>retireOfflineMeetingFootings(current,lastPosition.current??current.reset.player));
        setStatus("offline");
        if (event.code === 4003) { setExpired(true); return; }
        if (event.code === 4001) setError("다른 창에서 이 세계를 열었습니다.");
        if (event.code !== 1008 && event.code !== 4001 && event.code !== 4002) {
          retry = setTimeout(connect, delay);
          delay = Math.min(15_000, delay * 2);
        }
      };
      ws.onerror = () => ws.close();
    };
    connect();
    return () => { stopped = true; clearTimeout(retry); clearTimeout(connecting); socket.current?.close(); socket.current = null; online.current=false; peerTrail.clear(); finishImport(false); };
  }, [key,session,peerTrail,finishImport,rememberOfflineImport,rememberCreations]);
  const send = useCallback((message: {type:string; [key:string]:unknown}) => {
    if (message.type === "publish" && (pendingImport.current || offlineImport.current)) return false;
    if (socket.current?.readyState === WebSocket.OPEN && codec.current) {
      try { for (const frame of codec.current.encode(message)) socket.current.send(frame); return true; }
      catch (error) { setError((error as Error).message); }
    }
    return false;
  }, []);
  const pairId = view.pairId, partner = view.recipients[0];
  const publish = useCallback((world:World, createdAsset?:string) => {
    if (createdAsset && pairId) {
      const batch = pendingCreations.current;
      const assets = batch?.pairId === pairId ? batch.assets : [];
      if (!assets.includes(createdAsset)) rememberCreations({pairId,assets:[...assets,createdAsset]});
    }
    return send({type:"publish",world,creations:pendingCreations.current,
      creation:createdAsset && partner ? {asset:createdAsset,partner} : null});
  },[send,pairId,partner,rememberCreations]);
  const importWorld = useCallback((world: World, scope: string) => {
    if (pendingImport.current) return Promise.resolve(false);
    if (!online.current || socket.current?.readyState !== WebSocket.OPEN) {
      rememberCreations(null);
      rememberOfflineImport(scope);
      return Promise.resolve(true);
    }
    return new Promise<boolean | string>(resolve => {
      pendingImport.current={scope,resolve};
      setImporting(true);
      if (!send({type:"import",world,scope})) finishImport(false);
    });
  },[send,finishImport,rememberOfflineImport,rememberCreations]);
  const restoreImport = useCallback((scope: string, getWorld: () => World) => {
    if (!online.current || pendingImport.current || offlineImport.current !== scope) return;
    void importWorld(getWorld(),scope).then(result => { if (typeof result === "string") setError(result); });
  },[importWorld]);
  const changeRound = useCallback((world: World, next: MeetingIdentity | null, reconnect = false) => {
    const ws = socket.current;
    if (ws?.readyState === WebSocket.OPEN) send({type:"leave"});
    socket.current = null;
    ws?.close();
    online.current = false;
    if (!reconnect) { rememberOfflineImport(null); rememberCreations(null); }
    else {
      try {
        const batch = JSON.parse(sessionStorage.getItem(creationsKey) ?? "null");
        pendingCreations.current = typeof batch?.pairId === "string" && Array.isArray(batch.assets) && batch.assets.every((id:unknown)=>typeof id==="string") ? batch : null;
      } catch { /* Keep any unsent in-memory creations. */ }
      try { offlineImport.current = sessionStorage.getItem(importKey) === next?.id ? next.id : null; }
      catch { if (offlineImport.current !== next?.id) offlineImport.current = null; }
    }
    resume.current = reconnect;
    resetId.current = 0;
    lastPosition.current = null;
    lastPresence.current = null;
    lastSent.current = null;
    peerTrail.clear();
    setRejected(null);
    setExpired(false);
    setError("");
    setView(localMeetingView(next?.id ?? documentId,world));
    setPresence({peers:[],canWhistle:false});
    setStatus(next ? "connecting" : "offline");
    setSession(next);
  }, [documentId,send,peerTrail,rememberOfflineImport,importKey,creationsKey,rememberCreations]);
  const position = useCallback((player: MeetingPosition, playing: boolean) => {
    lastPosition.current=player;
    if(!online.current)setView(current=>retireOfflineMeetingFootings(current,player));
    if (!online.current || !socket.current || socket.current.bufferedAmount > 64 * 1024) return;
    const previous = lastSent.current;
    if (previous && previous.playing === playing && previous.reset === resetId.current && sameMeetingPosition(previous.player, player)) return;
    if (send({ type: "position", player, playing, resetId:resetId.current }))
      lastSent.current = { player: { ...player }, playing, reset: resetId.current };
  }, [send]);
  const subscribeWhistle = useCallback((listener: (event: MeetingWhistle) => void) => {
    listeners.current.add(listener);
    return () => { listeners.current.delete(listener); };
  }, []);
  return { key, documentId, view, presence, status, error, enabled, expired, changeRound, send, publish, importWorld, restoreImport, importing, position, subscribeWhistle, rejected, turnClock, peerTrail };
}
