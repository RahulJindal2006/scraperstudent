import { describe, expect, test } from "vitest";
import { emptyPlan } from "@/lib/plan/schema";
import { heuristicFit, judgeTitle, searchTitles } from "@/lib/plan/titles";

const plan = { ...emptyPlan(), roleFocus: ["product management", "AI engineering"] };
plan.recruiterTypes = { university: true, earlyTalent: true, talentAcquisition: true, technicalRecruiter: true, coordinator: false, hiringManagers: false };

describe("judgeTitle", () => {
  test("keeps recruiting titles and ranks the best-fitting first", () => {
    const score = (t: string) => {
      const v = judgeTitle(t, plan);
      if (!v.keep) throw new Error(`${t} was dropped: ${v.reason}`);
      return v;
    };
    expect(score("University Recruiter").group).toBe("university");
    expect(score("Campus Recruiting Manager").group).toBe("university");
    expect(score("University Relations Manager").group).toBe("university");
    expect(score("Early Careers Recruiter").group).toBe("earlyTalent");
    expect(score("Emerging Talent Program Manager").group).toBe("earlyTalent");
    expect(score("Senior Technical Recruiter, AI").group).toBe("technicalRecruiter");
    expect(score("Talent Acquisition Partner").group).toBe("talentAcquisition");
    expect(score("University Recruiter").score).toBeGreaterThan(score("Technical Recruiter").score);
    expect(score("Technical Recruiter").score).toBeGreaterThan(score("Recruiter").score);
    expect(score("Senior Technical Recruiter, AI").score).toBeGreaterThan(score("Technical Recruiter").score);
  });

  test("drops recruiters outside the role focus unless that focus was asked for", () => {
    for (const t of ["Sales Recruiter", "Campus Recruiter, Finance", "Supply Chain Campus Recruiting Lead", "Executive Recruiter", "Retail Talent Acquisition Partner"]) {
      expect(judgeTitle(t, plan).keep, t).toBe(false);
    }
    const finance = { ...plan, roleFocus: ["finance"] };
    expect(judgeTitle("Campus Recruiter, Finance", finance).keep).toBe(true);
    // A retail word must not be confused with the "ai" in the role focus.
    expect(judgeTitle("Retail Recruiter", plan).keep).toBe(false);
  });

  test("drops interns, students and people who are not recruiters", () => {
    for (const t of ["Software Engineer Intern", "University Recruiting Intern", "Recruiting Co-op", "Student", "HR Business Partner", "Software Engineer", "", null]) {
      expect(judgeTitle(t, plan).keep, String(t)).toBe(false);
    }
    expect(judgeTitle("Intern Program Manager, University Recruiting", plan).keep).toBe(true);
  });

  test("respects the recruiter types chosen in the plan", () => {
    expect(judgeTitle("Recruiting Coordinator", plan).keep).toBe(false);
    const withCoordinators = { ...plan, recruiterTypes: { ...plan.recruiterTypes, coordinator: true } };
    expect(judgeTitle("Recruiting Coordinator", withCoordinators).keep).toBe(true);
    const onlyUniversity = { ...plan, recruiterTypes: { university: true, earlyTalent: false, talentAcquisition: false, technicalRecruiter: false, coordinator: false, hiringManagers: false } };
    expect(judgeTitle("Talent Acquisition Partner", onlyUniversity).keep).toBe(false);
    expect(judgeTitle("University Recruiter", onlyUniversity).keep).toBe(true);
  });

  test("hiring managers are off by default and kept only when asked for", () => {
    expect(judgeTitle("Director of Product", plan).keep).toBe(false);
    const withManagers = { ...plan, recruiterTypes: { ...plan.recruiterTypes, hiringManagers: true } };
    const v = judgeTitle("Director of Product", withManagers);
    expect(v.keep && v.group).toBe("hiringManagers");
  });
});

test("searchTitles follows the plan", () => {
  const titles = searchTitles(plan);
  expect(titles).toContain("university recruiter");
  expect(titles).toContain("technical recruiter");
  expect(titles).not.toContain("recruiting coordinator");
  expect(new Set(titles).size).toBe(titles.length);
});

test("heuristicFit only states what the title shows", () => {
  expect(heuristicFit("university", "University Recruiter", plan).fit).toBe("High");
  expect(heuristicFit("technicalRecruiter", "Technical Recruiter, AI", plan).fit).toBe("High");
  expect(heuristicFit("technicalRecruiter", "Technical Recruiter", plan).fit).toBe("Medium");
  expect(heuristicFit("talentAcquisition", "Recruiter", plan).fit).toBe("Medium");
  expect(heuristicFit("coordinator", "Recruiting Coordinator", plan).fit).toBe("Low");
});
