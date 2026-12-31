import { UserButton, useAuth } from "@clerk/react";
import { T, useMessages } from "gt-react";
import { CircleUserRoundIcon, LogInIcon, LogOutIcon, RotateCwIcon } from "lucide-react";

import { useOidcSession } from "../../cloud/NathanAuthShell";
import { hasCloudPublicConfig, isOidcCloudConfig } from "../../cloud/publicConfig";
import { Dialog, DialogPanel, DialogPopup, DialogTitle, DialogTrigger } from "../ui/dialog";
import { SidebarMenu, SidebarMenuButton, SidebarMenuItem } from "../ui/sidebar";
import { retryClerkLoad, useClerkLoadFailed } from "./clerkLoadFailure";
import { T3_CONNECT_ACCOUNT_PAGES } from "./T3ConnectAccountPages";
import { T3ConnectUserProfilePage } from "./T3ConnectUserProfilePage";
import { useT3ConnectAuthPrompt } from "./useT3ConnectAuthPrompt";

export function T3ConnectSidebarSignIn() {
  if (!hasCloudPublicConfig()) return null;
  if (isOidcCloudConfig()) return <OidcSidebarSignIn />;

  return <ConfiguredT3ConnectSidebarSignIn />;
}

export function T3ConnectSidebarAvatar() {
  if (!hasCloudPublicConfig()) return null;
  if (isOidcCloudConfig()) return <OidcSidebarAccount />;

  return <ConfiguredT3ConnectSidebarAvatar />;
}

function OidcSidebarSignIn() {
  const { isLoaded, isSignedIn, openAuthPrompt } = useOidcSession();
  if (!isLoaded || isSignedIn) return null;
  return (
    <SidebarMenu>
      <SidebarMenuItem>
        <SidebarMenuButton onClick={openAuthPrompt}>
          <LogInIcon />
          <span className="max-md:sr-only">
            <T>Sign in to gmackonnect</T>
          </span>
        </SidebarMenuButton>
      </SidebarMenuItem>
    </SidebarMenu>
  );
}

function OidcSidebarAccount() {
  const { isLoaded, isSignedIn, userId, signOut } = useOidcSession();
  if (!isLoaded || !isSignedIn) return null;
  return (
    <SidebarMenu>
      <SidebarMenuItem>
        <Dialog key={userId}>
          <DialogTrigger render={<SidebarMenuButton />}>
            <CircleUserRoundIcon />
            <span className="max-md:sr-only">gmackonnect</span>
          </DialogTrigger>
          <DialogPopup className="max-w-2xl">
            <DialogTitle className="sr-only">gmackonnect</DialogTitle>
            <DialogPanel>
              <T3ConnectUserProfilePage />
            </DialogPanel>
          </DialogPopup>
        </Dialog>
      </SidebarMenuItem>
      <SidebarMenuItem>
        <SidebarMenuButton onClick={signOut}>
          <LogOutIcon />
          <span className="max-md:sr-only">
            <T>Sign out</T>
          </span>
        </SidebarMenuButton>
      </SidebarMenuItem>
    </SidebarMenu>
  );
}

function ConfiguredT3ConnectSidebarAvatar() {
  const { isLoaded, isSignedIn } = useAuth();
  const m = useMessages();

  if (!isLoaded || !isSignedIn) return null;

  return (
    <UserButton
      appearance={{
        elements: {
          avatarBox: "size-7",
          // Clerk's unlayered trigger reset (padding, radius, background) beats layered utilities.
          userButtonTrigger: "mb-1! rounded-lg! p-1! hover:bg-sidebar-row-hover!",
        },
      }}
    >
      {T3_CONNECT_ACCOUNT_PAGES.map((page) => (
        <UserButton.UserProfilePage
          key={page.url}
          label={m(page.label)}
          labelIcon={page.icon}
          url={page.url}
        >
          {page.content}
        </UserButton.UserProfilePage>
      ))}
    </UserButton>
  );
}

function ConfiguredT3ConnectSidebarSignIn() {
  const { isLoaded, isSignedIn } = useAuth();
  const loadFailed = useClerkLoadFailed();
  const { openAuthPrompt } = useT3ConnectAuthPrompt();

  if (loadFailed) {
    return (
      <SidebarMenu>
        <SidebarMenuItem>
          <SidebarMenuButton onClick={retryClerkLoad}>
            <RotateCwIcon />
            <span>
              <T>Retry gmackonnect</T>
            </span>
          </SidebarMenuButton>
        </SidebarMenuItem>
      </SidebarMenu>
    );
  }
  if (!isLoaded || isSignedIn) return null;

  return (
    <SidebarMenu>
      <SidebarMenuItem>
        <SidebarMenuButton onClick={openAuthPrompt}>
          <LogInIcon />
          <span>
            <T>Sign in to gmackonnect</T>
          </span>
        </SidebarMenuButton>
      </SidebarMenuItem>
    </SidebarMenu>
  );
}
