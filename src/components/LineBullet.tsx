import { lineStyle } from "@/lib/mta";

export function LineBullet({
  line,
  size = 20,
  active = true,
  onClick,
  title,
}: {
  line: string;
  size?: number;
  active?: boolean;
  onClick?: () => void;
  title?: string;
}) {
  const { bg, fg } = lineStyle(line);
  const common = {
    width: size,
    height: size,
    fontSize: Math.round(size * 0.55),
    background: active ? bg : "transparent",
    color: active ? fg : "#94a3b8",
    boxShadow: active ? "none" : "inset 0 0 0 1.5px #334155",
  } as const;
  const cls =
    "inline-flex shrink-0 items-center justify-center rounded-full font-bold leading-none transition";
  if (onClick) {
    return (
      <button
        type="button"
        onClick={onClick}
        title={title}
        aria-pressed={active}
        style={common}
        className={`${cls} cursor-pointer hover:scale-110 ${active ? "" : "hover:text-slate-200"}`}
      >
        {line}
      </button>
    );
  }
  return (
    <span title={title} style={common} className={cls}>
      {line}
    </span>
  );
}
