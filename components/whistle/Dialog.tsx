"use client";
import { useEffect, useRef, type ReactNode } from "react";
import { useLanguage } from "./Language";

export function Dialog({
  title,
  heading,
  children,
  onClose,
  className = "",
}: {
  title: string;
  heading?: ReactNode;
  children: ReactNode;
  onClose: () => void;
  className?: string;
}) {
  const { t } = useLanguage();
  const ref = useRef<HTMLDialogElement>(null);
  const pressedHere = useRef(false);
  useEffect(() => {
    const d = ref.current;
    d?.showModal();
    return () => d?.close();
  }, []);
  return (
    <dialog
      ref={ref}
      className={`dialog ${className}`}
      aria-label={title}
      onCancel={e => { e.stopPropagation(); onClose(); }}
      onPointerDownCapture={() => { pressedHere.current = true; }}
      onPointerCancelCapture={() => { pressedHere.current = false; }}
      onClickCapture={e => {
        // A tap that opens a dialog can deliver its subsequent click to a button inside it.
        if (e.detail > 0 && !pressedHere.current) {
          e.preventDefault();
          e.stopPropagation();
        }
        pressedHere.current = false;
      }}
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="dialog-inner">
        <header className="dialog-heading">
          {heading ?? <h2>{title}</h2>}
          <button
            className="dialog-close"
            aria-label={t("닫기")}
            onClick={onClose}
          >
            <svg
              width="16"
              height="16"
              viewBox="0 0 16 16"
              fill="none"
              aria-hidden="true"
            >
              <path
                d="m4 4 8 8M12 4l-8 8"
                stroke="currentColor"
                strokeWidth="1.4"
              />
            </svg>
          </button>
        </header>
        {children}
      </div>
    </dialog>
  );
}
