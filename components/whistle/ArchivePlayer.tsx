import { useEffect, useMemo, useRef, useState } from "react";
import { openArchivedPlay } from "@/lib/archive";
import { createSimulation, stepSimulation, type Player, type World } from "@/lib/world";
import { createWorldDeriver } from "@/lib/world-derivation";
import { SceneLoading, useLanguage, userErrorMessage } from "./Language";
import { PlayControls } from "./PlayControls";
import Scene from "./Scene";
import { useGameAudio } from "./useGameAudio";

export default function ArchivePlayer({ id }: { id: string }) {
  const { t } = useLanguage();
  const [world, setWorld] = useState<World>();
  const [error, setError] = useState("");
  useEffect(() => {
    const controller = new AbortController();
    openArchivedPlay(id, controller.signal).then(value => {
      if (controller.signal.aborted) return;
      document.title = value.title || "Whistle";
      setWorld(value);
    }).catch(e => {
      if (!controller.signal.aborted) setError(userErrorMessage(e, "아카이브 요청에 실패했습니다."));
    });
    return () => controller.abort();
  }, [id]);
  if (error) return <main><p role="alert">{t(error)}</p></main>;
  return world ? <Playback world={world} /> : <SceneLoading />;
}

function Playback({ world }: { world: World }) {
  const audio = useGameAudio("playback");
  const [simulation, setSimulation] = useState(() => createSimulation(world));
  const [mode, setMode] = useState<"walk" | "crouch">("walk");
  const derive = useMemo(createWorldDeriver, []);
  const derivation = useMemo(() => derive(world, simulation.actors), [derive, world, simulation.actors]);
  const spawn = useMemo(() => ({ ...world.start, yaw: 0 }), [world]);
  const player = useRef<Player>(spawn);
  const controls = useRef(new Set<string>());
  const stick = useRef({ x: 0, y: 0 });
  useEffect(() => {
    audio.play();
    return () => audio.stop();
  }, [audio]);
  useEffect(() => {
    if (!world.rules.some(rule => rule.enabled)) return;
    const timer = setInterval(() => {
      if (!player.current.falling) setSimulation(previous => stepSimulation(world, previous, player.current));
    }, 700);
    return () => clearInterval(timer);
  }, [world]);
  return <main className="studio playing" aria-label={world.title}>
    <section className="play-shell">
      <Scene world={world} mode="play" simulation={simulation} derivation={derivation} initialPlayer={spawn}
        onPlayer={p => { player.current = p; }} controls={controls} stick={stick}
        onControlsReset={() => setMode("walk")}
        onAudioFrame={frame => audio.movement(frame, world, simulation.actors, derivation)} />
      <div className="crosshair" />
      <PlayControls controls={controls} stick={stick} player={player} movementMode={mode} onMovementModeChange={setMode} />
    </section>
  </main>;
}
