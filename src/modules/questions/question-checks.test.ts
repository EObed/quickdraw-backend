import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  checkDifficultyMix,
  checkQuestion,
  findNearDuplicates,
  OPTION_TEXT_MAX,
  QUESTION_TEXT_MAX,
} from "./question-checks.js";
import type { SeedQuestion } from "./question-file.schema.js";
import { loadQuestionFiles } from "./question-files.js";

const question = (changes: Partial<SeedQuestion> = {}): SeedQuestion => ({
  key: "science-001",
  difficulty: "easy",
  text: "Which planet is closest to the Sun?",
  options: ["Mercury", "Venus", "Earth", "Mars"],
  correctIndex: 0,
  explanation: "Mercury orbits closest to the Sun.",
  ...changes,
});

describe("checkQuestion", () => {
  it("passes a well-formed question", () => {
    expect(checkQuestion(question(), "science")).toEqual({ errors: [], warnings: [] });
  });

  describe("errors", () => {
    it("wants the key to start with the file's name", () => {
      expect(checkQuestion(question({ key: "sci-001" }), "science").errors).toEqual([
        'key should start with "science-" (the file\'s name)',
      ]);
    });

    it("limits the question and option lengths", () => {
      const long = checkQuestion(
        question({
          text: `${"x".repeat(QUESTION_TEXT_MAX)}?`,
          options: ["Mercury", "y".repeat(OPTION_TEXT_MAX + 1), "Earth", "Mars"],
        }),
        "science",
      );
      expect(long.errors).toHaveLength(2);
      expect(
        checkQuestion(question({ text: "x".repeat(QUESTION_TEXT_MAX) }), "science").errors,
      ).toEqual([]);
    });

    it("refuses options that depend on their position", () => {
      for (const option of ["All of the above", "None of these", "Both of the above"]) {
        const result = checkQuestion(
          question({ options: ["Mercury", "Venus", "Earth", option] }),
          "science",
        );
        expect(result.errors).toHaveLength(1);
      }
    });
  });

  describe("warnings", () => {
    it("notices the answer in the question, unless a wrong option is there too", () => {
      expect(
        checkQuestion(question({ text: "Is Mercury the planet closest to the Sun?" }), "science")
          .warnings,
      ).toEqual(['the question contains the answer "Mercury"']);
      // "Which is closer, Mercury or Venus?" names both, so it gives nothing away.
      expect(
        checkQuestion(
          question({ text: "Which is closer to the Sun, Mercury or Venus?" }),
          "science",
        ).warnings,
      ).toEqual([]);
    });

    it("matches whole words only, ignoring case and accents", () => {
      const pele = question({
        key: "football-001",
        text: "Which Brazilian is known simply as PELÉ to fans?",
        options: ["Pelé", "Zico", "Kaká", "Rivaldo"],
      });
      expect(checkQuestion(pele, "football").warnings).toEqual([
        'the question contains the answer "Pelé"',
      ]);
      // "Mars" inside "Marshall" is not the word Mars.
      const marshall = question({
        text: "Which planet did the Marshall Space Flight Center study?",
        options: ["Mars", "Venus", "Earth", "Mercury"],
      });
      expect(checkQuestion(marshall, "science").warnings).toEqual([]);
    });

    it("flags time-sensitive words unless a year pins the question down", () => {
      expect(
        checkQuestion(question({ text: "Who is the reigning F1 world champion?" }), "science")
          .warnings,
      ).toEqual(['"reigning" may go out of date; pin it to a year or rephrase']);
      expect(
        checkQuestion(question({ text: "Who was the reigning F1 champion in 2010?" }), "science")
          .warnings,
      ).toEqual([]);
    });

    it("flags an answer much longer than every other option", () => {
      const result = checkQuestion(
        question({
          text: "What was Disney's first animated feature film?",
          options: ["Snow White and the Seven Dwarfs", "Pinocchio", "Fantasia", "Bambi"],
        }),
        "science",
      );
      expect(result.warnings).toEqual([
        "the answer is much longer than every other option, which gives it away",
      ]);
    });
  });
});

describe("checkDifficultyMix", () => {
  const mix = (easy: number, medium: number, hard: number) => [
    ...Array.from({ length: easy }, () => question({ difficulty: "easy" })),
    ...Array.from({ length: medium }, () => question({ difficulty: "medium" })),
    ...Array.from({ length: hard }, () => question({ difficulty: "hard" })),
  ];

  it("accepts 30/50/20 within 5 points", () => {
    expect(checkDifficultyMix(mix(300, 500, 200))).toBeNull();
    expect(checkDifficultyMix(mix(35, 45, 20))).toBeNull();
  });

  it("refuses a mix more than 5 points off", () => {
    expect(checkDifficultyMix(mix(40, 40, 20))).toBe(
      "difficulty mix is 40% easy, 40% medium, 20% hard (aim for 30% easy, 50% medium, 20% hard, ±5%)",
    );
  });

  it("leaves categories under 100 questions alone", () => {
    expect(checkDifficultyMix(mix(99, 0, 0))).toBeNull();
  });
});

describe("findNearDuplicates", () => {
  it("finds nearly the same wording, and the same answer with similar wording", () => {
    const pairs = findNearDuplicates([
      question({ key: "science-001", text: "Which planet is closest to the Sun?" }),
      question({ key: "science-002", text: "Which planet is the closest one to the Sun?" }),
      question({
        key: "science-003",
        text: "Who was the 2010 Formula 1 world champion?",
        options: ["Sebastian Vettel", "Fernando Alonso", "Mark Webber", "Lewis Hamilton"],
      }),
      question({
        key: "science-004",
        text: "Which driver won the 2010 Formula 1 championship?",
        options: ["Sebastian Vettel", "Jenson Button", "Kimi Raikkonen", "Nico Rosberg"],
      }),
    ]);
    expect(pairs).toEqual([
      ["science-001", "science-002"],
      ["science-003", "science-004"],
    ]);
  });

  it("keeps apart questions that only look alike", () => {
    expect(
      findNearDuplicates([
        question({ key: "science-001", text: "Which planet is closest to the Sun?" }),
        question({
          key: "science-002",
          text: "Which planet is farthest from the Sun?",
          options: ["Neptune", "Uranus", "Saturn", "Jupiter"],
        }),
      ]),
    ).toEqual([]);
  });
});

describe("loadQuestionFiles with the content checks", () => {
  it("reports errors as problems and rules of thumb as warnings", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "questions-"));
    try {
      writeFileSync(
        path.join(dir, "science.json"),
        JSON.stringify({
          category: "Science",
          description: "Test.",
          questions: [
            question({ key: "sci-001" }),
            question({ key: "science-002", text: "Is Mercury a hot planet?" }),
          ],
        }),
      );

      const { files, problems, warnings } = loadQuestionFiles(dir);

      expect(files).toHaveLength(1);
      expect(problems).toEqual([
        'science.json › questions[0] (sci-001): key should start with "science-" (the file\'s name)',
      ]);
      expect(warnings).toEqual([
        'science.json › questions[1] (science-002): the question contains the answer "Mercury"',
      ]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
