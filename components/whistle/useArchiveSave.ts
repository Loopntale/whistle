import { useRef, useState } from "react";
import { publishWorld } from "@/lib/archive";
import { ARCHIVE_FILE_LIMIT, type ArchiveKind } from "@/lib/archive-protocol";
import { userErrorMessage } from "./Language";

export function useArchiveSave() {
  const queue = useRef(Promise.resolve());
  const latest = useRef(0);
  const [failure, setFailure] = useState<{ reason: string; retry?: (pin?: string) => void } | null>(null);
  function upload(file: Blob, kind: ArchiveKind, pin: string, intro?: string) {
    const sequence = ++latest.current;
    setFailure(null);
    queue.current = queue.current.then(async () => {
      try {
        await publishWorld(file, kind, pin, { intro });
      } catch (error) {
        if (sequence === latest.current) {
          setFailure({
            reason: userErrorMessage(error, "아카이브 요청에 실패했습니다."),
            retry: file.size <= ARCHIVE_FILE_LIMIT ? (replacement = pin) => upload(file, kind, replacement, intro) : undefined,
          });
        }
      }
    });
  }
  return { upload, failure, dismiss: () => setFailure(null) };
}
