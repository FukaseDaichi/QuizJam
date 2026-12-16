import { useEffect, useState } from "react";
import { Timer } from "lucide-react";
import { remainingSeconds } from "../lib/time";

/**
 * 残り秒数。capSeconds を渡すと、残りがそれより長い間はその秒数で止めて見せる
 * （問読みの締切は「読み終わり＋秒数」なので、読み上げ中は減らさず、読み終わってから数える）
 */
export function CountdownTimer({ deadlineAt, clockOffsetMs, size = "md", capSeconds }: { deadlineAt: number | null; clockOffsetMs: number; size?: "md" | "lg"; capSeconds?: number }) {
  const read = () => {
    const s = remainingSeconds(deadlineAt, clockOffsetMs);
    return s !== null && capSeconds !== undefined ? Math.min(s, capSeconds) : s;
  };
  const [sec, setSec] = useState(read);
  useEffect(() => {
    setSec(read());
    if (deadlineAt === null) return;
    const id = setInterval(() => setSec(read()), 200);
    return () => clearInterval(id);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [deadlineAt, clockOffsetMs, capSeconds]);

  const text = sec === null ? "--" : `${sec}`;
  const urgent = sec !== null && sec <= 5;
  return (
    <div className={`inline-flex items-center gap-2 rounded-2xl px-4 py-2 font-black tabular-nums ${
      urgent ? "bg-orange-500 text-white" : "bg-amber-100 text-amber-900"
    } ${size === "lg" ? "text-5xl" : "text-2xl"}`} aria-live="polite">
      <Timer size={size === "lg" ? 36 : 22} aria-hidden />
      {text}
      {sec !== null && <span className={size === "lg" ? "text-2xl" : "text-base"}>秒</span>}
    </div>
  );
}
