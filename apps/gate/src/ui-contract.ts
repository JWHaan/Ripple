/** Settings page <-> resolver contract for Gate (apps/gate/src/settings-ui). */
export type PairingView =
  | { readonly status: 'UNPAIRED' }
  /** Redeemed but not confirmed: usable for nothing except retrying. */
  | { readonly status: 'PENDING'; readonly workspaceUuid: string }
  | { readonly status: 'ACTIVE'; readonly workspaceUuid: string; readonly brainHost: string; readonly pairedAt: string }
  | { readonly status: 'UNAVAILABLE'; readonly message: string };

export interface SettingsResolverApi {
  readonly getPairing: { readonly payload: Record<string, never>; readonly result: PairingView };
  readonly pair: { readonly payload: { readonly connection: string }; readonly result: { readonly ok: boolean; readonly message: string; readonly view: PairingView } };
}
