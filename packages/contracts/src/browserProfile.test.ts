(findBrowserProfile,
  it("ships the MetaMask wallet profile as a persistent built-in", () => {
    const resolved = resolveBrowserProfiles([work]);

    expect(resolved.map((profile) => profile.id)).toEqual([
      DEFAULT_BROWSER_PROFILE_ID,
      INCOGNITO_BROWSER_PROFILE_ID,
      "metamask",
      work.id,
    ]);
    expect(findBrowserProfile(resolved, "metamask")?.kind).toBe("persistent");
  }));
