import { forwardRef } from "react";

export type TipMood = "idle" | "happy" | "listen" | "think" | "point" | "celebrate" | "worried" | "wave";

/**
 * Tip, the Fingertip mascot: a round yellow fingertip with a nail, two eyes and one small pointing hand.
 * Purely decorative (aria-hidden). Everything Tip "says" is already spoken and captioned.
 * In "point" mood the hand turns toward the CSS variable --tip-angle (degrees, 0 = right, 90 = down),
 * which the app writes straight onto the element so guidance never re-renders React.
 */
export const Tip = forwardRef<HTMLSpanElement, { mood?: TipMood; size?: number; className?: string }>(function Tip(
  { mood = "idle", size = 96, className = "" },
  ref,
) {
  return (
    <span ref={ref} className={`tip tip-${mood} ${className}`} style={{ width: size, height: size }} aria-hidden="true">
      <svg viewBox="0 0 120 120" width="100%" height="100%" focusable="false">
        <g className="tip-shadow">
          <ellipse cx="60" cy="110" rx="26" ry="4" />
        </g>
        <g className="tip-bob">
          {/* Pointing hand: an arm that pivots around the body centre */}
          <g className="tip-arm-wrap" transform="translate(60 66)">
            <g className="tip-arm">
              <path d="M30 0 H52" className="tip-limb-line" />
              <circle cx="56" cy="0" r="7.5" className="tip-hand" />
              <path d="M30 0 H51" className="tip-limb" />
            </g>
          </g>
          {/* Second arm, only raised when celebrating or waving */}
          <g className="tip-arm2-wrap" transform="translate(60 66)">
            <g className="tip-arm2">
              <path d="M-30 0 H-52" className="tip-limb-line" />
              <circle cx="-56" cy="0" r="7.5" className="tip-hand" />
              <path d="M-30 0 H-51" className="tip-limb" />
            </g>
          </g>
          {/* Body: a fingertip seen from the front, rounder at the top */}
          <path className="tip-body" d="M60 24 C84 24 97 42 97 64 C97 88 80 102 60 102 C40 102 23 88 23 64 C23 42 36 24 60 24 Z" />
          {/* Nail */}
          <path className="tip-nail" d="M60 30 C73 30 80 37 80 44 C80 49 73 51 60 51 C47 51 40 49 40 44 C40 37 47 30 60 30 Z" />
          {/* Print lines, a nod to the fingerprint */}
          <path className="tip-print" d="M38 86 C46 93 74 93 82 86" />
          {/* Brows (worried / think) */}
          <path className="tip-brow tip-brow-l" d="M41 58 L52 54" />
          <path className="tip-brow tip-brow-r" d="M79 58 L68 54" />
          {/* Eyes */}
          <g className="tip-eyes">
            <g className="tip-look">
              <ellipse cx="48" cy="68" rx="5.2" ry="7" className="tip-eye" />
              <ellipse cx="72" cy="68" rx="5.2" ry="7" className="tip-eye" />
              <circle cx="49.8" cy="65.4" r="1.7" className="tip-glint" />
              <circle cx="73.8" cy="65.4" r="1.7" className="tip-glint" />
            </g>
          </g>
          {/* Happy closed eyes for celebrating */}
          <g className="tip-joy">
            <path d="M42 69 Q48 61 54 69" />
            <path d="M66 69 Q72 61 78 69" />
          </g>
          {/* Mouth */}
          <path className="tip-mouth tip-mouth-smile" d="M53 80 Q60 86 67 80" />
          <path className="tip-mouth tip-mouth-o" d="M60 79.5 m-3.2 0 a3.2 3.6 0 1 0 6.4 0 a3.2 3.6 0 1 0 -6.4 0" />
          <path className="tip-mouth tip-mouth-flat" d="M54 82 Q60 79 66 82" />
        </g>
        {/* Listening: sound arcs */}
        <g className="tip-waves">
          <path d="M103 52 Q110 64 103 76" />
          <path d="M110 46 Q120 64 110 82" />
        </g>
        {/* Thinking: three dots */}
        <g className="tip-dots">
          <circle cx="92" cy="22" r="3.6" />
          <circle cx="103" cy="14" r="3.6" />
          <circle cx="114" cy="6" r="3.6" />
        </g>
        {/* Celebrating: ink sparks */}
        <g className="tip-sparks">
          <path d="M20 22 L26 30" />
          <path d="M12 44 L22 46" />
          <path d="M100 22 L94 30" />
          <path d="M108 44 L98 46" />
          <path d="M60 4 L60 14" />
        </g>
      </svg>
    </span>
  );
});
