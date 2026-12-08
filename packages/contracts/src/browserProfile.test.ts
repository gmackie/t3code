import { expect, it } from "@effect/vitest";

import {
  DEFAULT_BROWSER_PROFILE_ID,
  findBrowserProfile,
  INCOGNITO_BROWSER_PROFILE_ID,
  resolveBrowserProfiles,
  type BrowserProfile,
} from "./browserProfile.ts";

it("ships the MetaMask wallet profile as a persistent built-in", () => {
  const work: BrowserProfile = { id: "profile-work", name: "Work", kind: "persistent" };
  const resolved = resolveBrowserProfiles([work]);

  expect(resolved.map((profile) => profile.id)).toEqual([
    DEFAULT_BROWSER_PROFILE_ID,
    INCOGNITO_BROWSER_PROFILE_ID,
    "metamask",
    work.id,
  ]);
  expect(findBrowserProfile(resolved, "metamask")?.kind).toBe("persistent");
});
