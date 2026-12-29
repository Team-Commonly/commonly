// What several gradings of the same work say together. A test that fails by bad
// luck must not decide a run, so a failed grade is graded twice more in fresh
// containers, and a test counts as failed only if it failed in two of the three.
// The rule is the same in every arm.
//
// A grading is {why, tests}. why is null when the tests ran, or timeout, and
// then every test counts as failed in it. tests is [{id, hidden, passed, ran}].

export const failingIn = ({ tests }, leftOut) => tests.filter((test) => !test.passed && !leftOut.includes(test.id)).map((test) => test.id);

export const isFail = (grading, leftOut) => grading.why !== null || failingIn(grading, leftOut).length > 0;

// gradings holds one, or three when the first failed. leftOut names the tests
// that failed at least once on the reference solution. They count in no arm.
export function settle(gradings, leftOut) {
  const needed = gradings.length === 1 ? 1 : 2;
  const timeouts = gradings.filter((grading) => grading.why === 'timeout').length;
  if (timeouts >= needed) return { pass: false, why: 'timeout', failed: [] };
  const times = new Map();
  for (const grading of gradings) for (const id of failingIn(grading, leftOut)) times.set(id, (times.get(id) ?? 0) + 1);
  const failed = [...times].filter(([, n]) => n + timeouts >= needed).map(([id]) => id);
  // One timeout and one failure of the same test make two.
  return { pass: failed.length === 0, why: null, failed };
}
