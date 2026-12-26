import React from "react";
function rnd(seed) {
  let x = seed;
  return () => (x = (Math.imul(1664525, x) + 1013904223) >>> 0) / 4294967296;
}
function Drawing({mobile=false}:{mobile?:boolean}) {
  const r = rnd(32);
  const mountains = (y, j) => {
    let pts = [];
    for (let x = 0; x <= 1370; x += 3) {
      let v =
        y +
        Math.sin(x / 130 + j) * 37 +
        Math.cos(x / 58) * 15 +
        Math.cos(x / 26 + j) * 6 +
        Math.sin(x / 11) * 2 +
        r() * 4;
      pts.push(x + "," + v.toFixed(1));
    }
    return pts.join(" ");
  };
  const pine = (x, h, y, i) => (
    <g
      key={i}
      transform={"translate(" + x + " " + y + ") scale(" + h / 100 + ")"}
    >
      <path strokeWidth="2" d="M0 0L1 -100" />
      {Array.from({ length: 25 }, (_, k) => {
        const v = k * 3 - 94,
          w = (k + 4) * (0.42 + 0.52 * r());
        return (
          <path
            key={k}
            strokeWidth="1.45"
            d={
              "M" +
              -w +
              " " +
              (v + 9 + r() * 6) +
              "Q-3 " +
              (v + 6) +
              " 1 " +
              v +
              "L" +
              w +
              " " +
              (v + 7 + r() * 6)
            }
          />
        );
      })}
    </g>
  );
  return (
    <svg
      className="drawing"
      preserveAspectRatio="none"
      viewBox={mobile?"410 0 595 238":"0 0 1365 238"}
      fill="none"
      stroke="#3c4039"
      strokeLinejoin="round"
      strokeLinecap="round"
    >
      <rect width="1365" height="238" fill="#f3f0e8" stroke="none" />
      <circle cx="939" cy="95" r="53" fill="#dc7954" stroke="none" />
      {[117, 147, 184].map((y, j) => {
        const pts = mountains(y, j);
        return (
          <g key={j}>
            <path
              d={"M" + pts + "L1370 250H0Z"}
              fill={["#f6f4ee", "#f0eee6", "#e9e8dd"][j]}
              strokeWidth={1.25}
            />
            {pts
              .split(" ")
              .filter((_, i) => i % 2 === 0 && r() > 0.3)
              .map((pt, i) => {
                const [x, y] = pt.split(",").map(Number);
                return (
                  <path
                    opacity=".58"
                    d={
                      "M" +
                      x +
                      " " +
                      (y + r() * 6) +
                      "l" +
                      -r() * 20 +
                      " " +
                      r() * 30
                    }
                    key={i}
                    strokeWidth=".65"
                  />
                );
              })}
          </g>
        );
      })}
      <path
        d="M0 199Q120 158 280 207T715 210Q780 195 920 206T1365 170V243H0Z"
        fill="#f8f7f2"
      />
      {Array.from({ length: 64 }, (_, i) => {
        let x = r() * 1365;
        return (
          <path
            key={i}
            d={"M" + x + " " + (211 + r() * 26) + "l" + (3 + r() * 34) + " -1"}
            opacity=".5"
          />
        );
      })}
      {Array.from({ length: 37 }, (_, i) =>
        pine(
          i < 18 ? r() * 263 : 1090 + r() * 280,
          30 + 125 * r(),
          209 + r() * 35,
          i,
        ),
      )}
      <g transform="translate(351 152)" strokeWidth="2">
        <path
          d="M0 60V30L26 0L51 30V60H0M51 60H114V30H51M26 0H91L114 30H51Z"
          fill="#fffdf7"
        />
        <path d="M26 0H94L118 31H51Z" fill="#40423c" />
        <path
          d="M16 60V38H30V60M64 41h11v10H64zM87 41h11v10H87z"
          fill="#55564e"
        />
        <path d="M58 4V-10H67V4" fill="#414239" />
      </g>
      {[0, 1, 2, 3].map((i) => (
        <path
          key={i}
          d={
            "M" +
            (603 + i * 46) +
            " " +
            [91, 70, 82, 52][i] +
            "q6 -1 11 5q5 -7 13 -8"
          }
          strokeWidth="1.8"
        />
      ))}
    </svg>
  );
}

export default React.memo(Drawing);
