"use client";
import { useCallback, useEffect, useEffectEvent, useLayoutEffect, useRef, useState, useMemo } from "react";
import { lazy, Suspense, type ComponentProps } from "react";
import { useLanguage, SceneLoading } from "@/components/whistle/Language";

import {
  MAX_WORLD_TITLE,
  createSimulation,
  stepSimulation,
  type World,
  type Asset,
  type Player,
  type Event,
  type Simulation,
} from "@/lib/world";
import { emptySymbol, initializeWorkshop, completeSymbol, refillSymbols } from "@/lib/workshop";
import { TurnBar, useWorkshopTurn } from "@/components/whistle/TurnBar";
import type { TerrainTool } from "@/lib/tile";
import { ArchiveDialog, ArchiveIntroField, ArchivePinField } from "@/components/whistle/ArchiveDialog";
import { archivePinPattern } from "@/lib/archive-protocol";
import { downloadWorld, downloadPlayableWorld, loadPlayRuntime } from "@/lib/sharing";
import { useArchiveSave } from "@/components/whistle/useArchiveSave";
import { useWorldDocument } from "@/components/whistle/useWorldDocument";
import { SoundMaker } from "@/components/whistle/SoundMaker";
import { contentKind, contentLimitMessage, MAX_CONTENT_COUNT, MAX_LIBRARY_SIZE, receivedMaterialIds, validateContentCounts } from "@/lib/content-limits";
import { pendingMeetingMaterials, recoverMeetingContent } from "@/lib/meeting-client";
import { useGameAudio } from "@/components/whistle/useGameAudio";
import { editSound } from "@/lib/audio/game-parameters";
import { withSymbolColors } from "@/lib/symbol-color";
import { useWorldPersistence } from "@/components/whistle/useWorldPersistence";
import { newMeetingIdentity } from "@/components/whistle/useMeetingRoom";
import { browserWorldStore, type SavedRound } from "@/lib/browser-world";
import { useLiveWorldPublisher } from "@/components/whistle/useLiveWorldPublisher";
import { EditorToolbar } from "@/components/whistle/EditorToolbar";
import { EditorPalette } from "@/components/whistle/EditorPalette";
import { EditorBoard } from "@/components/whistle/EditorBoard";
import { PlayControls } from "@/components/whistle/PlayControls";
import { DebugOverlay } from "@/components/whistle/DebugOverlay";
import type { MeetingSession } from "@/components/whistle/ConnectedWorld";
import { MeetingOverlay, meetingVisuals } from "@/components/whistle/MeetingTools";
import { createMeetingWorld, fixMeetingStart, withLocalMeetingWorld, meetingGlobal, meetingLocal, meetingOwner, meetingReturnPosition, authoredMaterialCount, MEETING_MATERIAL_LIMIT, MEETING_MATERIAL_MESSAGE } from "@/lib/meeting";
import { useMeetingWhistle } from "@/components/whistle/useMeetingWhistle";
import { portalWorld } from "@/lib/portal-protocol";
import {
  floorHeight,
  type Surface,
} from "@/lib/terrain";
import {
  Dialog,
  AssetMaker,
} from "@/components/whistle/Dialogs";
const LazyScene = lazy(() => import("@/components/whistle/Scene"));
function Scene(props: ComponentProps<typeof LazyScene>) {
  return <Suspense fallback={<SceneLoading />}><LazyScene {...props} /></Suspense>;
}
export default function Home({ meeting, standalone = false }: { meeting: MeetingSession; standalone?: boolean }) {
  const { t } = useLanguage();
  const initialWorld = useMemo(() => initializeWorkshop(structuredClone(meeting.view.ownWorld)), []);
  const turn = useWorkshopTurn(meeting);
  const importScope = meeting.enabled ? meeting.view.id : "solo";
  const currentImportScope = useRef(importScope);
  currentImportScope.current = importScope;
  const initialPlayer = useMemo(() => ({...meetingGlobal(0,initialWorld.start),yaw:0}), []);
  const browserStorage = useMemo(() => browserWorldStore(meeting.key,meeting.documentId),[meeting.key,meeting.documentId]);
  const [selected, setSelected] = useState<string | null>(null),
    [placingAsset, setPlacingAsset] = useState<string | null>(null),
    [contentType, setContentType] = useState<"image" | "text" | "sound">("image"),
    [placingStart, setPlacingStart] = useState(false);
  const [simulation, setSimulation] = useState<Simulation>(() =>
      createSimulation(initialWorld),
    ),
    [playing, setPlaying] = useState(standalone),
    [debugVisible, setDebugVisible] = useState(false),
    [log, setLog] = useState<Event[]>([]),
    [editorMessage, setEditorMessage] = useState(""),
    [showMaker, setShowMaker] = useState(false),
    [editingAsset, setEditingAsset] = useState<Asset | undefined>(),
    [newDialog, setNewDialog] = useState(false),
    [switchingRound, setSwitchingRound] = useState(false),
    [pendingFile, setPendingFile] = useState<{file: File; scope: string} | null>(null),
    [saveName, setSaveName] = useState(""),
    [archivePin, setArchivePin] = useState(""),
    [archiveIntro, setArchiveIntro] = useState(""),
    [fileDialog, setFileDialog] = useState<"open" | "save" | "archive" | "publish" | "publishPlay" | "retryPublish" | "local" | null>(null),
    [playKey, setPlayKey] = useState(0);
  const makeButton = useRef<HTMLButtonElement>(null);
  const studio = useRef<HTMLElement>(null);
  const hasPlayed = useRef(false);
  useLayoutEffect(() => {
    if (!playing && !hasPlayed.current) return;
    hasPlayed.current = true;
    const overflow = document.body.style.overflow;
    if (playing) document.body.style.overflow = "hidden";
    window.scrollTo({top: 0, left: 0, behavior: "instant"});
    if (!playing) makeButton.current?.focus({preventScroll: true});
    const frame = requestAnimationFrame(() => window.scrollTo({top: 0, left: 0, behavior: "instant"}));
    return () => {
      cancelAnimationFrame(frame);
      if (playing) document.body.style.overflow = overflow;
    };
  }, [playing]);
  const [movementMode, setMovementMode] = useState<"walk" | "crouch">("walk");
  const [spawn, setSpawn] = useState<Player>(initialPlayer);
  const [surface, setSurface] = useState<Surface>("soft"),
    [terrainTool, setTerrainTool] = useState<TerrainTool>("surface");
  const simulationRef = useRef(simulation),
    player = useRef<Player>(initialPlayer),
    controls = useRef(new Set<string>()),
    stick = useRef({ x: 0, y: 0 }),
    file = useRef<HTMLInputElement>(null),
    filePicker = useRef<string | null>(null),
    messageTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  simulationRef.current = simulation;
  const notify = useCallback((message: string) => {
    setEditorMessage(message);
    if (messageTimer.current) clearTimeout(messageTimer.current);
    messageTimer.current = setTimeout(() => setEditorMessage(""), 4200);
  }, []);
  const audio = useGameAudio();
  useEffect(() => {
    if (standalone) audio.play();
  }, [standalone, audio]);
  const [playRuntime, setPlayRuntime] = useState<string | null>("");
  const preparePlayer = () => {
    setPlayRuntime("");
    loadPlayRuntime().then(setPlayRuntime).catch(() => setPlayRuntime(null));
  };
  const openLocalSave = () => {
    setFileDialog("local");
    if (!playRuntime) preparePlayer();
  };

  const archiveSave = useArchiveSave();
  const whistle = useMeetingWhistle(meeting, playing, player, audio.whistle);
  const meetingReset = useRef(meeting.view.reset.id);
  useLayoutEffect(() => {
    const reset=meeting.view.reset;
    if(reset.id!==meetingReset.current){
      meetingReset.current=reset.id;player.current={...reset.player};setSpawn({...reset.player});
      controls.current.clear();setMovementMode("walk");setPlayKey(k=>k+1);
    }else if(meeting.status!=="online"){
      const owner=meetingOwner(Math.round(player.current.x),Math.round(player.current.z));
      const gate=meeting.view.connections.find(c=>!c.retired&&c.x===(owner===1?12:owner===2?25:-1));
      if(gate){const next=meetingReturnPosition(gate,player.current.yaw,"disconnect");player.current=next;setSpawn(next);controls.current.clear();setPlayKey(k=>k+1);}
    }
  },[meeting.view.reset,meeting.status]);
  const resetSimulation = useCallback((w: World) => {
    audio.reset();
    const next = createSimulation(w);
    simulationRef.current = next;
    setSimulation(next);
    setLog([]);

  }, [audio]);
  const {
    world, getWorld, deriveWorld, feedback, canUndo, canRedo,
    commit: updateWorld, edit: change, load: loadDocument,
    undo: undoDocument, redo: redoDocument, paint: paintDocument, endStroke, moveSymbol: moveDocumentSymbol, receiveAssets, syncConnectionFootings,
  } = useWorldDocument(initialWorld, resetSimulation);
  useEffect(() => { endStroke(); }, [turn.canPlace, turn.endsAt, endStroke]);
  useEffect(() => {
    if (!meeting.rejected) return;
    const restored = recoverMeetingContent(meeting.rejected.world,getWorld());
    loadDocument(restored, restored);
  }, [meeting.rejected, getWorld, loadDocument]);
  const sharedIds = useMemo(() => new Set(meeting.view.partnerMaterialIds ?? meeting.view.materials.map(a=>a.id)),
    [meeting.view.partnerMaterialIds,meeting.view.materials]);
  const ownActors = simulation.actors;
  const derivation = useMemo(
    () => deriveWorld(world, ownActors),
    [deriveWorld, world, ownActors],
  );
  const activeWorld = useMemo(()=>withLocalMeetingWorld(meeting.view,world,meeting.status==="online"),[meeting.view,world,meeting.status]);
  const baseSimulation = useMemo(() => createSimulation(activeWorld), [activeWorld]);
  const [playState,setPlayState]=useState<{world:World;simulation:Simulation}|null>(null);
  const activeSimulation=playState?.world===activeWorld?playState.simulation:baseSimulation;
  const playingState=useRef({world:activeWorld,simulation:activeSimulation});
  playingState.current={world:activeWorld,simulation:activeSimulation};
  const activeDerivation = useMemo(() => playing?deriveWorld(activeWorld, activeSimulation.actors):derivation,
    [playing,deriveWorld, activeWorld, activeSimulation.actors,derivation]);
  useEffect(()=>{
    if(!playing)return;
    const timer=setInterval(()=>{
      const current=playingState.current;
      if(player.current.falling||!current.world.rules.some(rule=>rule.enabled))return;
      const next=stepSimulation(current.world,current.simulation,player.current);
      playingState.current={world:current.world,simulation:next};setPlayState(playingState.current);
      if(next.events.length)setLog(previous=>[...next.events,...previous].slice(0,12));
    },700);
    return()=>clearInterval(timer);
  },[playing]);
  const symbols = world.assets.filter(asset => asset.image || asset.text?.trim() || asset.sound);
  const nextSoundName = String(Math.max(0, ...world.assets.filter(a => a.sound && /^[1-9]\d{0,5}$/.test(a.name)).map(a => Number(a.name))) + 1);
  const activeAsset = symbols.find(asset => asset.id === placingAsset)?.id ?? null;
  const editSymbol = (asset: Asset, objectId: string | null = null) => {
    setPlacingStart(false); setSelected(objectId);
    setEditingAsset({ ...asset });
    setContentType(asset.sound ? "sound" : asset.text !== undefined ? "text" : asset.prompt?.kind ?? "image");
    setShowMaker(true);
  };
  const openSymbolAt = (i: number, objectId?: string) => {
    const object = world.objects.filter(object => object.x === i % world.size && object.z === Math.floor(i / world.size) && (!objectId || object.id === objectId)).at(-1);
    const asset = world.assets.find(asset => asset.id === object?.asset);
    if (object && asset && (asset.image || asset.text?.trim() || asset.sound || emptySymbol(asset))) editSymbol(asset, object.id);
  };
  const changingRound = useRef(false);
  const handleLoad = useCallback((incoming: World, beforeUpgrade: World) => {
    audio.stop();
    if(incoming.size===12){fixMeetingStart(incoming);fixMeetingStart(beforeUpgrade);}
    incoming.connectionFootings=[];beforeUpgrade.connectionFootings=[];
    initializeWorkshop(incoming);
    loadDocument(incoming, beforeUpgrade);
    setSelected(null); setPlacingAsset(null); setShowMaker(false);
    setPlaying(false);
  }, [audio, loadDocument]);
  const changeRound = meeting.changeRound;
  const restoreEditor = useCallback(async (world: World, before: World, stored: boolean, round?: SavedRound) => {
    if (round && round.room === meeting.key) {
      handleLoad(world,before);
      changeRound(world,round,true);
    } else if (!stored && !round) {
      const identity = newMeetingIdentity();
      await browserStorage.startRound(world,identity);
      handleLoad(world,before);
      changeRound(world,identity);
    } else {
      const solo = round ? await browserStorage.endRound(world) : world;
      handleLoad(solo,round ? solo : before);
    }
  }, [browserStorage,changeRound,handleLoad,meeting.key]);
  const handleImport = async (imported: World, scope: string) => {
    if (changingRound.current || scope !== currentImportScope.current) return false;
    if (imported.size !== 12) return "12×12 맵을 사용합니다.";
    if (authoredMaterialCount(imported, sharedIds) > MEETING_MATERIAL_LIMIT) return MEETING_MATERIAL_MESSAGE;
    imported.connectionFootings=[];
    const next = withSymbolColors(initializeWorkshop(fixMeetingStart(imported)));
    const received = receivedMaterialIds(next);
    if (scope !== "solo") {
      for (const id of receivedMaterialIds(getWorld())) received.add(id);
      next.receivedMaterialIds = [...received];
      const result = await meeting.importWorld(portalWorld(next),scope);
      if (result !== true) return result;
      if (scope !== currentImportScope.current) return false;
      next.connectionFootings = getWorld().connectionFootings ?? [];
    }
    updateWorld(next);
    setSelected(null); setPlacingAsset(null); setShowMaker(false);
    return true;
  };
  const { ready, loading, saveStatus, resumeAutosave, importFile: loadFile } = useWorldPersistence({
    world, onLoad: restoreEditor, onImport: handleImport, notify, libraryLimit: MAX_LIBRARY_SIZE,
    storage: browserStorage, fallbackWorld: initialWorld, enabled: !standalone,
  });
  useLayoutEffect(() => {
    if (ready && meeting.status === "online") meeting.restoreImport(importScope, () => portalWorld(getWorld()));
  }, [ready, meeting.status, meeting.restoreImport, importScope, getWorld]);
  useLiveWorldPublisher(world, ready, !standalone);
  useEffect(()=>{
    if(!ready)return;
    if(!meeting.enabled)syncConnectionFootings([]);
    else if(meeting.view.documentReady)
      syncConnectionFootings(meeting.view.ownWorld.connectionFootings, meeting.view.ownWorld);
  },[ready,meeting.enabled,meeting.status,meeting.view.documentReady,meeting.view.ownWorld,syncConnectionFootings]);
  useEffect(() => {
    if(!ready || !meeting.enabled || meeting.status!=="online")return;
    const incoming = pendingMeetingMaterials(meeting.view,getWorld());
    if (incoming.length) receiveAssets(incoming);
  }, [meeting.view, meeting.enabled, meeting.status, world.assets, getWorld, receiveAssets, ready]);
  const ownTurn = turn.endsAt !== undefined && turn.canPlace;
  const publishWorld = useCallback((createdAsset?: string) => {
    meeting.publish(portalWorld(getWorld()),createdAsset);
  },[meeting.publish,getWorld]);
  useEffect(() => {
    if(!ready || meeting.status!=="online" || meeting.importing)return;
    const send=()=>publishWorld();
    let timer: ReturnType<typeof setTimeout> | undefined;
    if (ownTurn) send();
    else timer = setTimeout(send, 100);
    window.addEventListener("pagehide",send);
    return()=>{clearTimeout(timer);window.removeEventListener("pagehide",send);};
  },[world,ready,meeting.status,meeting.importing,publishWorld,ownTurn]);
  const canPlaceNow = () => {
    const current = meeting.enabled ? meeting.presence.turn : undefined;
    return !current || meeting.status === "online" && current.owner === meeting.view.id &&
      meeting.turnClock.server + performance.now() - meeting.turnClock.local < current.endsAt;
  };
  const undo = () => {
    if (!canPlaceNow()) return;
    if (undoDocument()) setSelected(null);
  };
  const redo = () => {
    if (!canPlaceNow()) return;
    if (redoDocument()) setSelected(null);
  };
  const enter = () => {
    setPlayState(null);
    setDebugVisible(new URLSearchParams(location.search).has("debug"));
    publishWorld();
    const p=player.current;
    const next=floorHeight(activeWorld,p.x,p.z,deriveWorld(activeWorld).structures)!==null?{...p,falling:false}:{...activeWorld.start,yaw:0};
    setSpawn(next);player.current=next;audio.play();setPlaying(true);setPlayKey(k=>k+1);
    controls.current.clear();setMovementMode("walk");
    meeting.position({...next,grounded:true},true);
  };
  const exit = () => {
    meeting.position({...player.current,grounded:!!player.current.grounded},false);
    audio.stop();setPlaying(false);controls.current.clear();setMovementMode("walk");
  };
  useEffect(() => {
    if (!playing) return;
    const playShortcut = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        if (e.repeat) return;
        if (document.pointerLockElement) document.exitPointerLock();
        else exit();
        return;
      }
      if (e.code !== "Backquote" || e.repeat || e.ctrlKey || e.metaKey || e.altKey) return;
      if (e.target instanceof HTMLElement && (e.target.isContentEditable || e.target.closest("input, textarea, select"))) return;
      e.preventDefault();
      setDebugVisible(visible => !visible);
    };
    window.addEventListener("keydown", playShortcut);
    return () => window.removeEventListener("keydown", playShortcut);
  }, [playing]);
  useEffect(
    () => () => {
      if (messageTimer.current) clearTimeout(messageTimer.current);
    },
    [],
  );
  const paint = (cells: number[], erase: boolean) => {
    if (!canPlaceNow()) { endStroke(); return; }
    const before = getWorld();
    const kind = contentKind(before.assets.find(a => a.id === activeAsset));
    if (!erase && kind) {
      const count = before.objects.filter(o => contentKind(before.assets.find(a => a.id === o.asset)) === kind).length;
      const added = cells.filter(i => !before.objects.some(o => o.asset === activeAsset && o.x === i % before.size && o.z === Math.floor(i / before.size))).length;
      if (count + added > MAX_CONTENT_COUNT) notify(contentLimitMessage[kind]);
    }
    paintDocument(cells, erase, { layer: activeAsset ? "symbols" : "tiles", assetId: activeAsset ?? undefined, surface, terrainTool });
    const after = getWorld();
    if (before !== after) {
      const sound = editSound(before, after, cells, deriveWorld(after));
      if (sound) audio.edit(sound);
    }
  };
  const saveAsset = (asset: Asset) => {
    const newlyCreated = !contentKind(getWorld().assets.find(a => a.id === asset.id));
    if (!world.assets.some(a=>a.id===asset.id) && world.assets.length >= MAX_LIBRARY_SIZE) { notify("재료 목록이 가득 찼습니다. 사용하지 않는 재료를 삭제해 주세요."); return; }
    if ((!world.assets.some(a => a.id === asset.id) || emptySymbol(world.assets.find(a => a.id === asset.id))) && authoredMaterialCount(world, sharedIds) >= MEETING_MATERIAL_LIMIT) {
      notify(MEETING_MATERIAL_MESSAGE); return;
    }
    if ((!asset.image && !asset.sound) || (contentType === "text" && !asset.text?.trim())) return;
    if (asset.sound) {
      asset = { ...asset, name: asset.name.trim().slice(0, 12) || nextSoundName };
    }
    change(w => {
      const previous = w.assets.find(a => a.id === asset.id);
      const index = w.assets.findIndex(a => a.id === asset.id);
      if (index >= 0) w.assets[index] = { ...asset, glyphColor: w.assets[index].glyphColor, prompt: previous?.prompt, ...(w.assets[index].received?{received:true}:{}) };
      else w.assets.push({ ...asset, glyphColor: undefined });
      const object = w.objects.find(o => o.id === selected);
      if (object) { object.asset = asset.id; object.scale = asset.defaultScale ?? 1; }
      else if (editingAsset) {
        for (const placed of w.objects) if (placed.asset === asset.id) placed.scale = asset.defaultScale ?? 1;
      }
      if (previous) completeSymbol(w, previous, selected ?? undefined);
      validateContentCounts(w, MAX_LIBRARY_SIZE);
    });
    if (meeting.enabled) publishWorld(newlyCreated ? asset.id : undefined);
    setShowMaker(false); setEditingAsset(undefined); setSelected(null); setPlacingAsset(null);
  };
  const openSave = () => {
    setSaveName(getWorld().title || "Whistle");
    setArchivePin("");
    setArchiveIntro("");
    if (standalone) openLocalSave();
    else setFileDialog("save");
  };
  const closeFileDialog = () => {
    setArchivePin("");
    setFileDialog(null);
  };
  const validArchivePin = archivePinPattern.test(archivePin);
  const saveFile = (destination: "local" | "archive", format: "edit" | "play") => {
    if (!saveName.trim() || (destination === "archive" && !validArchivePin)) return;
    const intro = destination === "archive" && format === "play" ? archiveIntro.trim() : undefined;
    if (intro === "") return;
    closeFileDialog();
    try {
      const current = { ...getWorld(), title: saveName.trim() };
      if (destination === "local" && format === "play") {
        downloadPlayableWorld(current, playRuntime ?? "", document.documentElement.lang);
        return;
      }
      const snapshot = new Blob([JSON.stringify(current, null, 2)], { type: "application/json" });
      if (destination === "archive") archiveSave.upload(snapshot, format, archivePin, intro);
      else downloadWorld(snapshot, current.title);
    } catch { notify("파일을 저장하지 못했습니다."); }
  };
  const deleteSymbol = () => {
    if (!editingAsset) return;
    if (!canPlaceNow()) return;
    change(w => {
      if (selected) w.objects = w.objects.filter(o => o.id !== selected);
      else {
        w.objects = w.objects.filter(o => o.asset !== editingAsset.id);
        w.assets = w.assets.filter(a => a.id !== editingAsset.id);
        w.rules = w.rules.filter(r => ![r.subject, r.source, r.replacement].includes(editingAsset.id));
      }
      refillSymbols(w);
    });
    setShowMaker(false); setEditingAsset(undefined); setSelected(null); setPlacingAsset(null);
  };
  const openLocalFile = useEffectEvent(async (selectedFile: File, scope: string, signal: AbortSignal) => {
    await loadFile(selectedFile, scope, signal);
    if (!signal.aborted) setPendingFile(null);
  });
  const chooseLocalFile = () => {
    filePicker.current = importScope;
    file.current?.click();
  };
  useEffect(() => {
    if (!pendingFile) return;
    if (pendingFile.scope !== importScope) {
      setPendingFile(null);
      return;
    }
    const controller = new AbortController();
    void openLocalFile(pendingFile.file, importScope, controller.signal);
    return () => controller.abort();
  }, [pendingFile, importScope]);
  const switchRound = async (action: "start" | "end" | "restart") => {
    if (changingRound.current || meeting.importing) return false;
    changingRound.current = true;
    setSwitchingRound(true);
    try {
      const current = getWorld();
      const joining = action === "start" || (action === "restart" && meeting.enabled);
      const identity = joining ? newMeetingIdentity() : null;
      const next = action === "restart" ? createMeetingWorld() : {...current,connectionFootings:[]};
      if (identity) await browserStorage.startRound(next,identity);
      else await browserStorage.endRound(next);
      if (action === "restart") handleLoad(next,next);
      else syncConnectionFootings([]);
      changeRound(next,identity);
      player.current={...meetingGlobal(0,next.start),yaw:0};
      setSpawn(player.current);
      controls.current.clear();
      setMovementMode("walk");
      setPlacingStart(false);
      setEditingAsset(undefined);
      meetingReset.current=0;
      resumeAutosave();
      setNewDialog(false);
      return true;
    } catch {
      notify("파일을 저장하지 못했습니다.");
      return false;
    } finally {
      changingRound.current = false;
      setSwitchingRound(false);
    }
  };
  const leaveMeeting = () => switchRound("end");
  const endExpiredRound = useEffectEvent(leaveMeeting);
  useEffect(() => { if (meeting.expired) void endExpiredRound(); },[meeting.expired]);
  const newWorld = () => { void switchRound("restart"); };
  useLayoutEffect(() => {
    const element = studio.current;
    if (!element) return;
    const viewport = window.visualViewport;
    const fit = () => {
      if (viewport && viewport.scale !== 1) return;
      element.style.setProperty("--viewport-height", `${viewport?.height || window.innerHeight}px`);
    };
    fit();
    window.addEventListener("resize", fit);
    viewport?.addEventListener("resize", fit);
    document.addEventListener("fullscreenchange", fit);
    document.addEventListener("webkitfullscreenchange", fit);
    return () => {
      window.removeEventListener("resize", fit);
      viewport?.removeEventListener("resize", fit);
      document.removeEventListener("fullscreenchange", fit);
      document.removeEventListener("webkitfullscreenchange", fit);
    };
  }, [loading, playing]);
  if(loading)return <SceneLoading />;
  return (
    <main ref={studio} inert={switchingRound || meeting.importing} className={`studio ${playing ? "playing" : ""}`}
      data-meeting-id={meeting.view.id} data-meeting-slot={meeting.view.slot} data-meeting-status={meeting.status} data-meeting-joined={meeting.view.joined.length}>
      <EditorToolbar
        playing={playing}
        saveStatus={standalone ? "로컬 파일" : saveStatus}
        onlineCount={meeting.presence.onlineCount ?? Math.max(1,meeting.presence.peers.filter(p=>p.online).length)}
        multiplayerEnabled={meeting.enabled}
        canToggleMultiplayer={ready}
        onToggleMultiplayer={standalone ? undefined : () => void switchRound(meeting.enabled ? "end" : "start")}
        connectionStatus={meeting.status}
        makeButton={makeButton}
        onEnter={enter}
        onExit={exit}
        onNew={() => setNewDialog(true)}
        onImport={standalone ? chooseLocalFile : () => setFileDialog("open")}
        onSave={openSave}
        notify={notify}
      />
      {!playing && (editorMessage || meeting.error) &&
        <p className="editor-message" role="status">{t(editorMessage || meeting.error || "")}</p>}
      {!playing && saveStatus.includes("부족") && <div className="editor-message" role="alert">
        {t("저장 공간이 부족합니다.")}
        <button onClick={openSave}>{t("파일 저장")}</button>
      </div>}
      {archiveSave.failure && !playing && <div className="editor-message" role="alert">
        <span>{t(archiveSave.failure.reason)}</span>
        {archiveSave.failure.retry && <button onClick={() => {
          if (archiveSave.failure?.reason === "암호가 맞지 않아요.") { setArchivePin(""); setFileDialog("retryPublish"); }
          else archiveSave.failure?.retry?.();
        }}>{t("아카이브 저장 재시도")}</button>}
        <button onClick={archiveSave.dismiss}>{t("닫기")}</button>
      </div>}
      {fileDialog && fileDialog !== "archive" && <Dialog title={t(fileDialog === "open" ? "불러오기" : fileDialog === "local" ? "로컬 저장" : fileDialog === "save" ? "파일 저장" : "아카이브 저장")} onClose={closeFileDialog}>
        {fileDialog !== "open" && fileDialog !== "retryPublish" && <label className="field archive-name">{t("파일 이름")}
          <input value={saveName} maxLength={MAX_WORLD_TITLE} onChange={e => setSaveName(e.target.value)} />
        </label>}
        {fileDialog === "publishPlay" && <ArchiveIntroField value={archiveIntro} onChange={setArchiveIntro} autoFocus />}
        {(fileDialog === "publish" || fileDialog === "publishPlay" || fileDialog === "retryPublish") &&
          <ArchivePinField value={archivePin} onChange={setArchivePin} autoFocus={fileDialog === "retryPublish"} />}
        <div className="file-choices">
          {fileDialog === "open" ? <>
            <button onClick={() => setFileDialog("archive")}>{t("아카이브")}</button>
            <button onClick={() => { chooseLocalFile(); setFileDialog(null); }}>{t("로컬 파일")}</button>
          </> : fileDialog === "local" ? <>
            <button disabled={!saveName.trim()} onClick={() => saveFile("local", "edit")}>{t("만들기용 (JSON)")}</button>
            <button disabled={!saveName.trim() || playRuntime === ""} onClick={playRuntime === null ? preparePlayer : () => saveFile("local", "play")}>{t("플레이용 (HTML)")}</button>
          </> : fileDialog === "publish" ? <>
            <button disabled={!saveName.trim() || !validArchivePin} onClick={() => saveFile("archive", "edit")}>{t("만들기용")}</button>
            <button disabled={!saveName.trim()} onClick={() => setFileDialog("publishPlay")}>{t("플레이용")}</button>
          </> : fileDialog === "publishPlay" ? <>
            <button onClick={() => setFileDialog("publish")}>{t("취소")}</button>
            <button disabled={!saveName.trim() || !archiveIntro.trim() || !validArchivePin} onClick={() => saveFile("archive", "play")}>{t("저장")}</button>
          </> : fileDialog === "retryPublish" ? <>
            <button onClick={closeFileDialog}>{t("취소")}</button>
            <button disabled={!validArchivePin} onClick={() => {
              archiveSave.failure?.retry?.(archivePin); closeFileDialog();
            }}>{t("저장")}</button>
          </> : <>
            <button onClick={() => setFileDialog("publish")}>{t("아카이브 저장")}</button>
            <button onClick={openLocalSave}>{t("로컬 저장")}</button>
          </>}
        </div>
        {fileDialog === "local" && playRuntime === null && <p role="alert">{t("파일을 저장하지 못했습니다.")}</p>}
      </Dialog>}
      {fileDialog === "archive" && <ArchiveDialog
        onClose={() => setFileDialog(null)}
        importScope={importScope}
        onOpen={async (world,scope) => {
          const result = await handleImport(world,scope);
          if (result === true) resumeAutosave();
          return result;
        }}
      />}
      {playing && (
        <section className="play-shell">
          <Scene
            key={playKey}
            world={activeWorld}
            simulation={activeSimulation}
            derivation={activeDerivation}
            mode="play"
            debugVisible={debugVisible}
            onPlayer={(p) => {player.current = p;meeting.position({...p,grounded:!!p.grounded},true);}}
            onAudioFrame={frame => audio.movement(frame, activeWorld, activeSimulation.actors, activeDerivation)}
            controls={controls}
            stick={stick}
            onControlsReset={() => setMovementMode("walk")}
            initialPlayer={spawn}
            meeting={meetingVisuals(meeting)}
          />
          <button className="play-return" aria-label={t("만들기로 돌아가기")} onClick={exit}>
            <svg viewBox="0 0 24 24" aria-hidden="true"><circle className="return-outline" cx="12" cy="12" r="8" /><circle cx="12" cy="12" r="8" /></svg>
          </button>
          <button className="meeting-whistle" aria-label="휘슬" disabled={!whistle.enabled}
            onKeyDown={event => { if (event.repeat) event.preventDefault(); }} onClick={whistle.blow}>
            <svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="8" /></svg>
          </button>
          <div className="crosshair" />
          <DebugOverlay visible={debugVisible} audio={audio} getWorld={() => activeWorld} derivation={activeDerivation} />
          <PlayControls
            key={`controls-${playKey}`}
            controls={controls}
            stick={stick}
            player={player}
            movementMode={movementMode}
            onMovementModeChange={setMovementMode}
          />
          <span className="sr-only" aria-live="polite">
            {log[0]?.message}
          </span>
        </section>
      )}
        <div className="workspace" hidden={playing}>
          <EditorPalette
            weather={world.weather} timeOfDay={world.timeOfDay} surface={surface} terrainTool={terrainTool} placingStart={placingStart}
            symbols={symbols} selectedSymbol={activeAsset ?? undefined}
            sharedSymbolIds={sharedIds}
            startLocked
            extraTools={meeting.view.pendingMaterials > 0 ? <small role="status">보관 공간이 부족해 재료 {meeting.view.pendingMaterials}개가 대기 중입니다.</small> : undefined}
            onSelectSurface={next => { setPlacingStart(false); setPlacingAsset(null); setSurface(next); setTerrainTool("surface"); }}
            onSelectTerrainTool={next => { setPlacingStart(false); setPlacingAsset(null); setTerrainTool(next); }}
            onTimeOfDayChange={timeOfDay => change(w => { w.timeOfDay = timeOfDay; })}
            onWeatherChange={weather => change(w => { w.weather = weather; })}
            canPlace={turn.canPlace}
            onSelectSymbol={id => { setPlacingStart(false); setPlacingAsset(activeAsset === id ? null : id); }}
            onEditSymbol={id => { const asset = world.assets.find(asset => asset.id === id); if (asset) editSymbol(asset); }}
            onToggleStart={() => { setPlacingAsset(null); setPlacingStart(!placingStart); }}
          />
          <EditorBoard
            world={world}
            actors={ownActors}
            derivation={derivation}
            feedback={feedback}
            placingAsset={activeAsset}
            onOpenSymbol={openSymbolAt}
            placingStart={placingStart}
            canHold={!placingStart}
            canUndo={canUndo && turn.canPlace}
            canRedo={canRedo && turn.canPlace}
            onUndo={undo}
            onRedo={redo}
            canPlace={turn.canPlace}
            turnEndsAt={turn.endsAt}
            turnBar={<TurnBar {...turn} />}
            onMoveSymbol={(id, index) => {
              if (!canPlaceNow()) return;
              endStroke(); moveDocumentSymbol(id, index);
            }}
            onPaint={paint}
            onEnd={endStroke}
            overlay={<MeetingOverlay meeting={meeting} />}
          />
          <aside className="preview-panel" aria-label={t("배치 결과")}>
            <div className="live-preview">
              {!playing && <Scene
                world={world}
                simulation={simulation}
                derivation={derivation}
                mode="overview"
                feedback={feedback}
                    meeting={meetingVisuals(meeting,true)}
              />}
              <button onClick={enter} aria-label={t("들어가기")}>
                <span aria-hidden="true">↗</span>
              </button>
            </div>
          </aside>
        </div>
      <input
        ref={file}
        type="file"
        accept=".json,.whistle.json,application/json"
        hidden
        onChange={e => {
          const selectedFile = e.currentTarget.files?.[0];
          const scope = filePicker.current ?? importScope;
          filePicker.current=null;
          e.currentTarget.value = "";
          if (selectedFile) setPendingFile({file:selectedFile,scope});
        }}
      />
      {showMaker && contentType === "sound" && <SoundMaker
        asset={editingAsset} defaultName={nextSoundName} onSave={saveAsset}
        placement={!!selected}
        deleteDisabled={!turn.canPlace}
        onDelete={editingAsset && !emptySymbol(editingAsset) ? deleteSymbol : undefined}
        onClose={() => { setShowMaker(false); setEditingAsset(undefined); setSelected(null); }}
      />}
      {showMaker && contentType !== "sound" && (
        <AssetMaker
          asset={editingAsset}
          contentType={contentType}
          onSave={saveAsset}
          placement={!!selected}
          deleteDisabled={!turn.canPlace}
          onDelete={editingAsset && !emptySymbol(editingAsset) ? deleteSymbol : undefined}
          onClose={() => {
            setShowMaker(false);
            setEditingAsset(undefined); setSelected(null);
          }}
        />
      )}
      {newDialog && (
        <Dialog title={t("다시 시작")} onClose={() => setNewDialog(false)}>
          <p>{t("현재 작업이 삭제됩니다.")}</p>
          <div className="new-actions">
            <button onClick={openSave}>
              {t("파일 저장")}
            </button>
            <button className="primary" onClick={newWorld}>
              {t("다시 시작")}
            </button>
          </div>
        </Dialog>
      )}
    </main>
  );
}
