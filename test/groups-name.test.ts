import { describe, expect, test } from "vitest";
import { checkName, MEMBER_NAME_MAX } from "../src/groups/name.js";

const reasonOf = (raw: string) => {
  const result = checkName(raw);
  return result.ok ? "ok" : result.reason;
};

describe("checkName", () => {
  test("trims, and stores composed characters", () => {
    expect(checkName("  Maya \n")).toEqual({ ok: true, name: "Maya" });
    expect(checkName("Zoe\u0308")).toEqual({ ok: true, name: "Zoë" });
  });

  test.each(["Maya", "J", "李小龙", "محمد", "Anne-Marie O'Neil", "Sam 🏃‍♀️", "👨‍👩‍👧‍👦", "❤️", "می‌خواهم"])("allows %s", (name) => {
    expect(checkName(name)).toEqual({ ok: true, name });
  });

  test("counts code points against the limit, after trimming", () => {
    expect(reasonOf(` ${"a".repeat(MEMBER_NAME_MAX)} `)).toBe("ok");
    expect(reasonOf("a".repeat(MEMBER_NAME_MAX + 1))).toBe("name_too_long");
    expect(reasonOf("🏃".repeat(MEMBER_NAME_MAX))).toBe("ok");
  });

  test.each(["", "   ", "\n\t", "\u200d", "\u3164", "\u2800"])("a name that shows nothing is empty (%j)", (name) => {
    expect(reasonOf(name)).toBe("name_empty");
  });

  test.each(["Ma\u0000ya", "Ma\nya", "Ma\tya", "\u202eayaM", "Ma\u200bya", "Ma\u2028ya", "Ma\ue000ya", "Ma\ud800ya"])(
    "refuses control and formatting characters (%j)",
    (name) => {
      expect(reasonOf(name)).toBe("name_characters");
    },
  );

  test.each(["fuck", "FuCk you", "xXfuckerXx", "f u c k", "f.u.c.k", "sh1t", "fück", "ｆｕｃｋ", "nazis", "@sshole", "fu\u200dck"])(
    "blocks %j",
    (name) => {
      expect(reasonOf(name)).toBe("name_blocked");
    },
  );

  test.each(["Lakshit", "Matsushita", "Scunthorpe", "Dick", "Kike", "Siriporn", "Cassandra", "Grapes", "J R"])(
    "doesn't block the real name or word %s",
    (name) => {
      expect(reasonOf(name)).toBe("ok");
    },
  );
});
