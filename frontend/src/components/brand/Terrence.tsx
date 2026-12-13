import { memo } from "react";
import { cn } from "@/lib/utils";
import { OpenTofuMark, TerraformMark } from "./EngineMarks";

export const terrencePoses = [
  "welcome",
  "empty",
  "healthy",
  "failed",
  "lost",
  "maintenance",
  "guide",
  "blocked",
  "interrupted",
  "ecosystem",
] as const;
export type TerrencePose = (typeof terrencePoses)[number];
export type TerrenceDetail = "full" | "small";
export type TerrenceSurface = "paper" | "transparent";

export const terrenceInk = "#203553";
const blue = "#75A8FF";
const shade = "#4D81E2";
const sky = "#BEDDFF";
const apricot = "#FFB58C";

const earAngles: Partial<Record<TerrencePose, readonly [number, number]>> = {
  welcome: [3, -3],
  ecosystem: [3, -3],
  healthy: [6, -6],
  failed: [-32, 32],
  lost: [-26, -5],
  interrupted: [-13, 13],
};

function Ears({ pose, small }: Readonly<{ pose: TerrencePose; small: boolean }>): React.JSX.Element {
  const [left, right] = earAngles[pose] ?? [0, 0];
  const bracket = (
    <>
      <path d="M96 115 76 99Q71 95 71 87L68 46Q67 33 80 33H101Q112 33 112 45L114 77Z" fill={shade} />
      <path d="M82 71 81 48H98" stroke={blue} strokeWidth="13" />
      {!small && <path className="terrence-secondary-detail" d="M82 71 81 48H98" stroke={sky} strokeWidth="6" />}
    </>
  );
  return (
    <g className="terrence-ears">
      <g className="terrence-ear-left" transform={`rotate(${left} 100 88)`}>
        {bracket}
      </g>
      <g className="terrence-ear-right" transform={`rotate(${right} 220 88) translate(320) scale(-1 1)`}>
        {bracket}
      </g>
    </g>
  );
}

/** Flippers fold over each object, with a seamless root against the body. */
function Paw({ right = false, inset = false }: Readonly<{ right?: boolean; inset?: boolean }>): React.JSX.Element {
  const offset = inset ? 8 : 0;
  return (
    <g className="terrence-paw" transform={right ? `translate(${320 - offset}) scale(-1 1)` : `translate(${offset})`}>
      <path d="M91 174C70 179 69 201 93 211 108 217 124 216 125 206 126 196 111 186 102 184" fill={blue} />
      <path d="M79 189Q84 207 120 209C110 220 76 203 79 189" fill={shade} stroke="none" />
    </g>
  );
}

function HeldProp({
  pose,
  small,
}: Readonly<{
  pose: Exclude<TerrencePose, "welcome" | "ecosystem" | "maintenance">;
  small: boolean;
}>): React.JSX.Element {
  switch (pose) {
    case "empty":
      return (
        <g className="terrence-prop" data-prop="box" strokeWidth="4">
          <path d="m112 200 48-18-12-11-48 18Zm48-18 48 18 12-11-48-18Z" fill="#FFD992" />
          <path d="m112 200 48-18 48 18v33l-48 18-48-18Z" fill="#E69B54" />
          <path d="m112 200 48 18 48-18-48-18Z" fill="#AD6C3A" />
          <path d="m160 218 48-18v33l-48 18Z" fill="#FFCA72" />
          <path d="m112 200 48 18-12 13-48-18Zm48 18 48-18 12 13-48 18Z" fill="#FFECB6" />
        </g>
      );
    case "healthy":
    case "failed": {
      const success = pose === "healthy";
      return (
        <g className="terrence-prop" data-prop={success ? "check" : "diagnostic"}>
          <rect x="108" y="184" width="104" height="59" rx="13" fill={success ? "#B5F3D9" : "#FFE0D5"} />
          <path
            d={success ? "m143 213 12 12 22-24" : "m149 202 22 23m0-23-22 23"}
            stroke={success ? "#17795E" : "#BD4549"}
            strokeWidth="7"
          />
        </g>
      );
    }
    case "lost":
      return (
        <g className="terrence-prop" data-prop="map" strokeWidth="4">
          <path d="m106 191 36-10 36 13 36-10v54l-36 10-36-13-36 10Z" fill="#FFF1D5" />
          <path d="m142 181 36 13v54l-36-13Z" fill="#FFD992" />
          {!small && (
            <g className="terrence-secondary-detail">
              <path d="M119 226q9-15 24-6c24 15 17-18 40-3" stroke="#986435" strokeDasharray="2 6" />
              <path d="m189 215 8 8m0-8-8 8" stroke="#C44E47" />
            </g>
          )}
        </g>
      );
    case "guide":
      return (
        <g className="terrence-prop" data-prop="book" strokeWidth="4">
          <path d="M104 199q28-11 56 2 28-13 56-2v46q-26-10-56 3-30-13-56-3Z" fill="#FC9655" />
          <path d="M110 187q25-8 50 6 25-14 50-6v48q-25-8-50 6-25-14-50-6Z" fill="#FFF7E3" />
          <path d="M160 193v48" stroke="#986435" />
          {!small && (
            <path
              className="terrence-secondary-detail"
              d="m128 202 18 3m-18 9 18 3m28-12 18-3m-18 15 18-3"
              stroke="#C99354"
              strokeWidth="3"
            />
          )}
        </g>
      );
    case "blocked":
      return (
        <g className="terrence-prop" data-prop="lock">
          <path d="M143 205v-8a17 17 0 0 1 34 0v8" strokeWidth="12" />
          <path d="M143 205v-8a17 17 0 0 1 34 0v8" stroke="#B2C1D4" strokeWidth="5" />
          <rect x="119" y="198" width="82" height="46" rx="10" fill="#FFD073" />
          <circle cx="160" cy="218" r="6" fill={terrenceInk} stroke="none" />
          <path d="M160 220v8" strokeWidth="6" />
        </g>
      );
    case "interrupted":
      return (
        <g className="terrence-prop" data-prop="cable">
          <path d="M106 213Q58 213 58 240m156-27q48 0 48 27" strokeWidth="10" />
          <path d="M106 213Q58 213 58 240m156-27q48 0 48 27" stroke={sky} strokeWidth="3" />
          <path d="M140 206h11m-11 14h11" />
          <path
            d="M112 196h28v34h-28q-12 0-12-12v-10q0-12 12-12Zm96 0h-32v34h32q12 0 12-12v-10q0-12-12-12Z"
            fill="#E5F0FF"
          />
          <path d="M185 208v10" stroke="#A6BDDA" />
          {!small && (
            <path className="terrence-secondary-detail" d="m160 186 3 8m11-5-3 6" stroke="#E58038" strokeWidth="4" />
          )}
        </g>
      );
  }
}

function FrontFlippers({ pose, small }: Readonly<{ pose: TerrencePose; small: boolean }>): React.JSX.Element | null {
  if (pose === "welcome" || pose === "ecosystem") return null;
  if (pose === "maintenance") {
    return (
      <>
        <g data-prop="hat">
          <path d="M88 83C89 39 124 19 160 19S231 39 232 83" fill="#FFBC52" />
          <path d="M145 66V25Q145 15 154 15H166Q175 15 175 25V66" fill="#FFDC82" />
          {!small && (
            <path
              className="terrence-secondary-detail"
              d="M110 66Q112 46 126 37M210 66Q208 46 194 37"
              stroke="#FFECAC"
              strokeWidth="7"
            />
          )}
          <rect x="79" y="75" width="162" height="16" rx="8" fill="#FFDC82" />
        </g>
        <g className="terrence-prop" data-prop="wrench">
          <path
            d="M242 215 260 166C248 158 250 141 261 136L262 151 275 156 286 145C292 159 285 171 271 170L254 219A6.3 6.3 0 0 1 242 215Z"
            fill="#C2D5EC"
          />
          <g className="terrence-paw">
            <path d="M227 174C253 161 273 173 268 187Q264 203 227 194" fill={blue} />
          </g>
        </g>
      </>
    );
  }
  return (
    <>
      <HeldProp pose={pose} small={small} />
      <Paw inset={pose === "blocked"} />
      <Paw right inset={pose === "blocked"} />
    </>
  );
}

function Face({ pose }: Readonly<{ pose: TerrencePose }>): React.JSX.Element {
  const neutral = pose === "blocked" || pose === "interrupted";
  const sad = pose === "failed" || pose === "lost";
  const greeting = pose === "welcome" || pose === "ecosystem";
  return (
    <g className="terrence-face">
      <path
        d="M160 98C125 79 94 101 94 134 94 158 121 175 160 175S226 158 226 134C226 101 195 79 160 98Z"
        fill="#F6FAFF"
        stroke="none"
      />
      <g className="terrence-eyes" transform={pose === "guide" || pose === "empty" ? "translate(0 5)" : undefined}>
        {pose === "healthy" ? (
          <path d="M116 132q9-17 19 0m50 0q10-17 19 0" strokeWidth="6" />
        ) : (
          <g stroke="none" fill={terrenceInk}>
            <ellipse cx="125" cy="128" rx="8" ry="11.5" />
            <ellipse cx="195" cy="128" rx="8" ry="11.5" />
            <circle cx="123" cy="124" r="3" fill="white" />
            <circle cx="193" cy="124" r="3" fill="white" />
          </g>
        )}
      </g>
      <g fill={apricot} stroke="none">
        <ellipse cx="114" cy="146" rx="10" ry="5" />
        <ellipse cx="206" cy="146" rx="10" ry="5" />
      </g>
      {greeting ? (
        <g stroke="none">
          <path d="M148 137Q160 140 172 137C177 136 175 156 160 156S143 136 148 137Z" fill={terrenceInk} />
          <path d="M151 147Q160 142 169 147Q160 159 151 147Z" fill={apricot} />
        </g>
      ) : (
        <path d={neutral ? "M153 146h14" : sad ? "M151 149q9-9 18 0" : "M150 141q10 13 20 0"} />
      )}
      {sad && <path d="m116 111q9-1 13-7m62 0q4 6 13 7" strokeWidth="4" />}
    </g>
  );
}

function Body({ small }: Readonly<{ small: boolean }>): React.JSX.Element {
  return (
    <>
      <path
        d="M124 63Q118 47 135 35Q133 47 144 50Q147 31 167 28Q159 40 166 49Q178 34 193 41Q181 49 188 61C223 69 242 95 242 133Q242 163 238 184C231 224 208 240 160 240S89 224 82 184Q78 163 78 133C78 98 93 75 124 63Z"
        fill={blue}
      />
      <g stroke="none">
        <path
          d="M80.5 136C94 193 226 193 239.5 136Q239 165 235 184C228 223 205 237.5 160 237.5S92 223 85 184Q81 165 80.5 136Z"
          fill={shade}
        />
        <path d="M122 163C87 201 112 232 160 232S233 201 198 163Z" fill="#D8EBFF" />
      </g>
      {!small && (
        <path
          className="terrence-secondary-detail"
          d="M97 102Q104 87 120 81M130 77l2-.5"
          stroke={sky}
          strokeWidth="6"
        />
      )}
    </>
  );
}

function BackFlippers({ pose, small }: Readonly<{ pose: TerrencePose; small: boolean }>): React.JSX.Element {
  const waving = pose === "welcome" || pose === "ecosystem";
  return (
    <>
      {(waving || pose === "maintenance") && <path d="M95 151Q61 151 53 187C49 205 61 207 74 198L98 184" fill={blue} />}
      {waving && (
        <g className="terrence-wave">
          <path d="M225 150C260 144 258 109 272 112 292 116 280 173 232 184" fill={blue} />
          {!small && <path className="terrence-secondary-detail" d="M269 94l1-12m14 16 10-9" stroke={shade} />}
        </g>
      )}
    </>
  );
}

const poseTransforms: Partial<Record<TerrencePose, string>> = {
  welcome: "rotate(-4 160 197)",
  ecosystem: "rotate(-4 160 197)",
  lost: "rotate(-5 160 197)",
  failed: "translate(160 244) scale(1.025 .93) translate(-160 -244)",
};

/** One rounded creature, short flippers, flat fills. Adjacent text carries the
 * state; small illustrations omit only secondary decoration, never the grip. */
export const Terrence = memo(function Terrence({
  pose = "welcome",
  className,
  animated = false,
  detail = "full",
  surface = "transparent",
}: Readonly<{
  pose?: TerrencePose;
  className?: string;
  animated?: boolean;
  detail?: TerrenceDetail;
  surface?: TerrenceSurface;
}>): React.JSX.Element {
  const small = detail === "small";
  return (
    <svg
      viewBox="0 0 320 280"
      fill="none"
      aria-hidden="true"
      focusable="false"
      className={cn("terrence-mascot", animated && "terrence-mascot--animated", className)}
      data-pose={pose}
      data-detail={detail}
      data-surface={surface}
    >
      {surface === "paper" && (
        <rect className="terrence-backplate" x="8" y="8" width="304" height="264" rx="28" fill="#EDF3FF" />
      )}
      {!small && (
        <ellipse
          className="terrence-secondary-detail"
          cx="159"
          cy="252"
          rx="86"
          ry="10"
          fill="currentColor"
          opacity=".07"
        />
      )}
      {pose === "ecosystem" && (
        <path
          className="terrence-orbit terrence-orbit--back"
          d="M25 101C44 48 130 63 184 82S295 121 297 177"
          stroke="#8FB5F0"
          strokeWidth="2"
          strokeLinecap="round"
          strokeDasharray="4 7"
        />
      )}
      <g
        className="terrence-body"
        stroke={terrenceInk}
        strokeWidth={small ? 6 : 5}
        strokeLinecap="round"
        strokeLinejoin="round"
      >
        <g className="terrence-pose" transform={poseTransforms[pose]}>
          <Ears pose={pose} small={small} />
          <path
            d="M106 209C76 222 76 253 109 253Q129 253 138 231M214 209C244 222 244 253 211 253Q191 253 182 231"
            fill={shade}
          />
          <path d="M90 239Q91 228 101 226M230 239Q229 228 219 226" stroke={blue} />
          <BackFlippers pose={pose} small={small} />
          <Body small={small} />
          <Face pose={pose} />
          {pose === "lost" && !small && (
            <path
              className="terrence-secondary-detail"
              d="m263 84 1-3c4-12 26-9 23 6-2 9-15 6-15 17m0 13v1"
              stroke={shade}
              strokeWidth="6"
            />
          )}
          <FrontFlippers pose={pose} small={small} />
        </g>
      </g>
      {pose === "ecosystem" && (
        <g data-prop="engine-marks">
          <path
            className="terrence-orbit terrence-orbit--front"
            d="M24 163C34 194 130 202 205 205Q240 207 261 207"
            stroke="#5476AC"
            strokeWidth="2"
            strokeLinecap="round"
            strokeDasharray="4 7"
          />
          {!small && (
            <g className="terrence-secondary-detail">
              <path
                d="M22 44Q23 55 33 56Q23 57 22 68Q21 57 11 56Q21 55 22 44Z"
                fill="#FFB24E"
                stroke="#FFB24E"
                strokeWidth="2"
                strokeLinejoin="round"
              />
              <circle cx="41" cy="226" r="4" fill={blue} />
              <path
                d="M258 228Q259 240 270 241Q259 242 258 254Q257 242 246 241Q257 240 258 228Z"
                fill={shade}
                stroke={shade}
                strokeWidth="2"
                strokeLinejoin="round"
              />
              <circle cx="283" cy="46" r="4" fill={blue} />
            </g>
          )}
          <g transform="rotate(-8 31 133)">
            <svg x="9" y="110" width="44" height="48">
              <TerraformMark />
            </svg>
          </g>
          <g transform="rotate(7 289 207)">
            <svg x="268" y="184" width="42" height="46">
              <OpenTofuMark />
            </svg>
          </g>
        </g>
      )}
    </svg>
  );
});

export const TerrenceLogo = memo(function TerrenceLogo({
  className,
  wordmark = false,
}: Readonly<{ className?: string; wordmark?: boolean }>): React.JSX.Element {
  return (
    <span className={cn("inline-flex items-center gap-2.5", className)}>
      <svg viewBox="0 0 40 40" fill="none" className="size-8 shrink-0" aria-hidden="true" focusable="false">
        <rect width="40" height="40" rx="12" fill={terrenceInk} />
        <path
          d="M6 17V9q0-2 2-2h4q2 0 2 2v3l2-1q0-5 5-6l-1 4 4-2-1 4 3 1V9q0-2 2-2h4q2 0 2 2v8Q38 33 20 33T6 17Z"
          fill={blue}
        />
        <path d="M20 17C14 14 10 17 10 22S14 29 20 29 30 27 30 22 26 14 20 17Z" fill="#F6FAFF" />
        <path d="M16 21v3m8-3v3" stroke={terrenceInk} strokeWidth="3.5" strokeLinecap="round" />
      </svg>
      {wordmark && (
        <span className="font-heading text-xl font-bold tracking-tight">
          terrence<span className="text-primary">.</span>
        </span>
      )}
    </span>
  );
});
