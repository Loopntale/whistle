"use client";
import { useEffect, useMemo, useRef } from "react";
import { createInteractionSession, type EditSound, type GameEvent } from "@/lib/audio/pd-session";
import { createGameAudio } from "@/lib/audio/game-audio";
import { playerSound, type PlayerAudioFrame } from "@/lib/audio/game-parameters";
import { createPlacedSounds } from "@/lib/audio/placed-sounds";
import { createPdSounds } from "@/lib/audio/pd-sounds";
import { openEngine, unlockAudio } from "@/lib/audio/pd-runtime";
import { createSoundscape } from "@/lib/audio/soundscape";
import { createGameSoundscape, type GameSoundscape } from "@/lib/audio/game-soundscape";
import { flatTerrain } from "@/lib/terrain";
import type { Actor, World, Player } from "@/lib/world";
import type { MeetingWhistle } from "@/lib/meeting";
import type { WorldDerivation } from "@/lib/world-derivation";

const BASE = `${import.meta.env.BASE_URL}audio/`;
const log = (message: string) => console.log(`[Whistle:Audio] ${message}`);
/** 전체 음소거 fade(초) */
const MASTER_FADE = 0.05;
/** 사운드스케이프 가운데 경로의 비상관 필터. 기본 끔, 주소에 `?diffuse`를 붙이면 켠 채로 시작한다.
 *  실행 중에는 F 키로 켜고 끈다(비교 청취). 키는 자판 위치(code)로 본다. */
const DIFFUSE_TOGGLE_CODE = "KeyF";
/** 오디오 버퍼 크기. 주소에 `?latency=playback`을 붙이면 큰 버퍼(끊김에 강함, 대신 발소리·편집음이 늦게 들림).
 *  `?latency=balanced`도 받는다. 없으면 브라우저 기본(interactive, 가장 짧음). */
const latencyHint = (): AudioContextLatencyCategory => {
  const value = typeof location === "undefined" ? null : new URLSearchParams(location.search).get("latency");
  return value === "playback" || value === "balanced" ? value : "interactive";
};
const diffuseEnabled = () => typeof location !== "undefined" && new URLSearchParams(location.search).has("diffuse");
/** 지형이 없는 맵의 평지 타일. 프레임마다 새 배열이면 영역을 매번 다시 나누므로 크기별로 하나만 만든다. */
const flatTiles = new Map<number, ReturnType<typeof flatTerrain>["tiles"]>();
const tilesOf = (world: World) => world.terrain?.tiles ?? flatTiles.get(world.size) ??
  flatTiles.set(world.size, flatTerrain(world.size).tiles).get(world.size)!;

/**
 * pd4web 엔진 1개(AudioContext도 엔진의 것. 페이지와 함께 계속 산다):
 *   상호작용 패치(edit·player·event) ─┐
 *   사운드스케이프(층별 영역 패치들) ──┼─→ 마스터 게인(음소거 fade) → 리미터 → 출력
 *   배치한 녹음 사운드(Pd 슬롯, 지형 높이별 재생 속도) ┘
 */
async function createGameMix(mode: "edit" | "playback") {
  const started = performance.now();
  const hint = latencyHint();
  const engine = await openEngine(BASE, { latencyHint: hint });
  const context = engine.context;
  let master: GainNode | undefined;
  try {
    // 엔진은 터치가 끝난 뒤에 열리므로, 폰 브라우저는 이 resume()을 다음 터치까지 미룬다.
    await context.resume();
    master = context.createGain();
    const limiter = context.createDynamicsCompressor();
    limiter.threshold.value = -3;
    limiter.knee.value = 0;
    limiter.ratio.value = 20;
    limiter.attack.value = 0.003;
    limiter.release.value = 0.25;
    master.connect(limiter).connect(context.destination);
    const session = await createInteractionSession(engine, undefined, master);
    const output = master;
    const diffuse = diffuseEnabled();
    const scape = createSoundscape({
      context,
      destination: master,
      diffuse,
      // 거리에 따른 음량은 game-soundscape가 영역 외곽까지 거리로 정한다(패너 감쇠는 쓰지 않음).
      rolloff: 0,
      // 영역 버스(whistle-region)는 영역마다 따로 간다(패치는 [r $1-whistle-region]).
      start: (_c, name) => engine.start(name),
      onEvent: (event) => {
        if (event.type === "error") console.warn(`[Whistle:Audio] ${event.id} ${event.patch} 로드 실패`, event.error);
        else if (event.type === "active" || event.type === "released") log(`${event.id} ${event.patch} ${event.type === "active" ? "켜짐" : "꺼짐"}`);
      },
    });
    log(`오디오 시작: ${context.sampleRate}Hz, 상호작용 패치 edit·player·event 준비됨 (${Math.round(performance.now() - started)}ms), 비상관 필터 ${diffuse ? "켬" : "끔"}, 지연 설정 ${hint} (${(context.baseLatency * 1000).toFixed(1)}ms)`);
    return {
      context, master: output, scape, diffuse, game: createGameSoundscape(scape, log),
      // 배치한 소리: Pd 슬롯(placed_sound.pd)
      playSound: createPdSounds(engine, undefined, mode),
      session: {
        ...session,
        // whistle-gate 대신 전체 마스터 게인으로 음소거한다(상호작용·사운드스케이프·녹음 사운드 모두).
        mute(muted: boolean) {
          const now = context.currentTime, gain = output.gain, current = gain.value;
          gain.cancelScheduledValues(now);
          gain.setValueAtTime(current, now);
          gain.linearRampToValueAtTime(muted ? 0 : 1, now + MASTER_FADE);
        },
        async close() {
          scape.dispose();
          await session.close();
          output.disconnect();
          // 엔진은 닫지 않는다(페이지당 하나). 다음 시작 때 같은 엔진을 다시 쓴다.
          await context.suspend();
        },
      },
    };
  } catch (error) {
    master?.disconnect();
    throw error;
  }
}

const INTERACTION_PATCH_NAMES = ["main"];

export type GameAudioDebug = {
  context: { state: AudioContextState; sampleRate: number; latencyHint: AudioContextLatencyCategory; baseLatency: number; outputLatency?: number } | null;
  /** 시작된 상호작용 패치(오디오가 시작되면 3개가 계속 돈다) */
  interaction: string[];
  /** 사운드스케이프 패치 인스턴스(loading·active·releasing 모두 Pd 엔진 슬롯 하나씩) */
  voices: { id: string; patch: string; state: string }[];
  soundscape: ReturnType<GameSoundscape["debug"]> | null;
  diffuse: boolean;
  enabled: boolean;
  paused: boolean;
  frame: PlayerAudioFrame | null;
  /** 플레이어 빠르기(칸/초, whistle-player speed) */
  speed: number;
  /** 배치한 소리(Pd 슬롯 placed_sound) */
  placed: ReturnType<ReturnType<typeof createPlacedSounds>["snapshot"]>;
};

export function useGameAudio(mode: "edit" | "playback" = "edit") {
  const controller = useRef<ReturnType<typeof createGameAudio> | null>(null);
  const recordings = useRef<ReturnType<typeof createPlacedSounds> | null>(null);
  const soundscape = useRef<GameSoundscape | null>(null);
  const mixRef = useRef<Awaited<ReturnType<typeof createGameMix>> | null>(null);
  const lastFrame = useRef<PlayerAudioFrame | null>(null);
  /** 플레이어 빠르기(칸/초, 수평): 오디오 프레임(약 80ms) 사이 위치 변화로 잰다. 중단과 순간이동은 무시 */
  const motion = useRef<{ x: number; z: number; time: number; speed: number } | null>(null);
  const enabled = useRef(false);
  const paused = useRef(false);
  const api = useMemo(() => {
    const get = () => controller.current ??= createGameAudio(
      async () => {
        const mix = await createGameMix(mode);
        mixRef.current = mix;
        recordings.current = createPlacedSounds(mix.context, () => {}, mix.master, mix.playSound);
        soundscape.current = mix.game;
        return mix.session;
      },
      (error) => console.warn("[Whistle:Audio] 오류", error),
    );
    const quiet = () => soundscape.current?.stop();
    return {
      edit: (sound: EditSound) => { motion.current = null; enabled.current = false; quiet(); recordings.current?.stop(); get().edit(sound); },
      play: () => { motion.current = null; enabled.current = true; paused.current = false; recordings.current?.stop(); get().play(); },
      stop: () => { motion.current = null; enabled.current = false; quiet(); recordings.current?.stop(); controller.current?.stop(); },
      reset: () => { motion.current = null; quiet(); recordings.current?.stop(); controller.current?.reset(); },
      movement: (frame: PlayerAudioFrame, world?: World, actors?: Actor[], derivation?: WorldDerivation) => {
        lastFrame.current = frame;
        const now = performance.now(), last = motion.current;
        const seconds = last ? (now - last.time) / 1000 : 0;
        const measured = last && seconds > 0 && seconds < 1 ? Math.hypot(frame.x - last.x, frame.z - last.z) / seconds : 0;
        // 프레임 간격이 고르지 않아 잰 값이 튄다. 앞 값과 절반씩 섞어 약하게 고른다(패치는 더 부드럽게 할 수 있다).
        const speed = last && seconds > 0 && seconds < 1 && measured <= 8 ? last.speed * 0.5 + measured * 0.5 : 0;
        motion.current = { x: frame.x, z: frame.z, time: now, speed };
        controller.current?.movement({ ...playerSound(frame), speed });
        if (!enabled.current || paused.current || !world) return;
        controller.current?.event("rain", world.weather === "rain");
        controller.current?.event("fallingstar", !!frame.meteors);
        soundscape.current?.frame(frame, {
          size: world.size,
          tiles: tilesOf(world),
          environment: derivation?.environment,
          structures: derivation?.structures,
        });
        if (actors) recordings.current?.update(world, actors, frame, derivation?.structures);
      },
      /** 디버그 오버레이용 현재 상태(읽기 전용 사본) */
      debug: (): GameAudioDebug => {
        const mix = mixRef.current;
        return {
          context: mix ? { state: mix.context.state, sampleRate: mix.context.sampleRate, latencyHint: latencyHint(),
            baseLatency: mix.context.baseLatency, outputLatency: mix.context.outputLatency } : null,
          interaction: mix ? INTERACTION_PATCH_NAMES : [],
          voices: mix?.scape.snapshot().voices ?? [],
          soundscape: soundscape.current?.debug() ?? null,
          diffuse: mix?.scape.diffuse() ?? false,
          enabled: enabled.current,
          paused: paused.current,
          frame: lastFrame.current,
          speed: motion.current?.speed ?? 0,
          placed: recordings.current?.snapshot() ?? [],
        };
      },
      /** whistle-event <이름> 1/0 (fallingstar: 디버그 화면의 1 키. rain은 위 movement가 날씨로 보낸다) */
      event: (name: GameEvent, on: boolean) => controller.current?.event(name, on),
      whistle: (source: Pick<MeetingWhistle, "x" | "z">, listener: Player) => {
        const distance = Math.hypot(source.x - listener.x, source.z - listener.z);
        const angle = Math.atan2(source.x - listener.x, -(source.z - listener.z)) - listener.yaw;
        controller.current?.whistle(1 / (1 + distance * .2), distance < .01 ? 0 : Math.sin(angle));
      },
    };
  }, [mode]);
  useEffect(() => {
    const pause = () => {
      motion.current = null;
      paused.current = true;
      soundscape.current?.stop();
      recordings.current?.stop(false);
      controller.current?.pause();
    };
    const visibility = () => { if (document.hidden) pause(); };
    const resume = () => {
      if (document.hidden) return;
      // 폰 브라우저는 터치·키 처리 중에만 소리를 켜 준다. 엔진의 AudioContext가 막혀 있으면 여기서 켠다.
      unlockAudio();
      paused.current = false;
      controller.current?.resume();
    };
    window.addEventListener("blur", pause);
    document.addEventListener("visibilitychange", visibility);
    window.addEventListener("pointerdown", resume);
    // 터치는 누를 때(pointerdown)가 아니라 뗄 때(pointerup·touchend)만 브라우저가 사용자 조작으로 친다.
    window.addEventListener("pointerup", unlockAudio);
    window.addEventListener("touchend", unlockAudio);
    window.addEventListener("keydown", resume);
    const toggleDiffuse = (event: KeyboardEvent) => {
      if (event.code !== DIFFUSE_TOGGLE_CODE || event.repeat || event.metaKey || event.ctrlKey || event.altKey) return;
      if (event.target instanceof HTMLElement && (event.target.isContentEditable || event.target.closest("input, textarea, select"))) return;
      const scape = mixRef.current?.scape;
      if (!scape) return;
      scape.setDiffuse(!scape.diffuse());
      log(`비상관 필터 ${scape.diffuse() ? "켬" : "끔"}`);
    };
    window.addEventListener("keydown", toggleDiffuse);
    return () => {
      window.removeEventListener("keydown", toggleDiffuse);
      window.removeEventListener("blur", pause);
      document.removeEventListener("visibilitychange", visibility);
      window.removeEventListener("pointerdown", resume);
      window.removeEventListener("pointerup", unlockAudio);
      window.removeEventListener("touchend", unlockAudio);
      window.removeEventListener("keydown", resume);
      recordings.current?.stop();
      recordings.current = null;
      soundscape.current = null;
      controller.current?.dispose();
      controller.current = null;
    };
  }, []);
  return api;
}
