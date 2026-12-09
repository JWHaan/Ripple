<script lang="ts">
  import type { CapsuleCheck, CapsuleRowResult } from '../../capsule-gate.ts';
  import { CAPSULE_STATE_LABEL, type Tone } from '../format.ts';
  import Badge from './Badge.svelte';

  let { check }: { check: CapsuleCheck } = $props();

  const RESULT: Record<CapsuleRowResult, { readonly label: string; readonly tone: Tone }> = {
    PASS: { label: 'passes', tone: 'ok' },
    FAIL: { label: 'still fails', tone: 'danger' },
    FAIL_OTHER: { label: 'fails differently', tone: 'danger' },
    ERROR: { label: 'could not run', tone: 'danger' },
    NOT_RUN: { label: 'not run', tone: 'neutral' },
    PENDING: { label: 'running', tone: 'info' },
  };

  const badge = $derived(CAPSULE_STATE_LABEL[check.state]);
</script>

<section class="card" data-state={check.state}>
  <header>
    <div>
      <h2>Capsules</h2>
      <p class="sub">
        Customer bugs pinned on this branch. Each one reruns on this pull request's exact commit
        {#if check.run !== null}<span class="mono">· pipeline #{check.run.buildNumber}</span>{/if}
      </p>
    </div>
    <Badge tone={badge.tone} label={badge.label} pulse={check.state === 'CAPSULE_RUN_PENDING' && check.run !== null} />
  </header>

  {#if check.state === 'CAPSULE_HARNESS_CHANGED'}
    <div class="warning" role="note">
      <strong>The capsule harness changed.</strong>
      This pull request edits {check.harnessFiles.join(', ')}, which decides what the capsule run checks, so a pass here could be faked. Land harness changes in their own pull request, reviewed by a person.
    </div>
  {/if}

  {#if check.capsules.length > 0}
    <ul>
      {#each check.capsules as row (row.id)}
        {@const result = RESULT[row.result]}
        <li data-tone={result.tone}>
          <span class="dot" aria-hidden="true"></span>
          <div class="body">
            <div class="row">
              <code>{row.id}</code>
              <span class="issue">{row.issueKey}</span>
              {#if row.title !== null}<span class="title">{row.title}</span>{/if}
            </div>
            {#if row.detail !== ''}<p class="detail">{row.detail}</p>{/if}
          </div>
          <span class="result">{result.label}</span>
        </li>
      {/each}
    </ul>
  {/if}

  <p class="message">{check.message}</p>
</section>

<style>
  .card {
    background: var(--surface);
    border: 1px solid var(--border);
    border-radius: var(--radius);
    padding: 20px 22px;
  }
  .card[data-state='CAPSULE_FAILING'],
  .card[data-state='CAPSULE_HARNESS_CHANGED'],
  .card[data-state='CAPSULE_UNVERIFIABLE'] {
    border-color: color-mix(in srgb, var(--danger) 45%, var(--border));
  }
  .card[data-state='CAPSULES_PASSING'] {
    border-color: color-mix(in srgb, var(--ok) 40%, var(--border));
  }
  header {
    display: flex;
    justify-content: space-between;
    align-items: flex-start;
    gap: 12px;
    margin-bottom: 14px;
  }
  h2 {
    margin: 0 0 4px;
    font-size: 14px;
    font-weight: 600;
  }
  .sub {
    margin: 0;
    color: var(--faint);
    font-size: 12.5px;
  }
  .mono,
  code {
    font-family: var(--mono);
  }
  .warning {
    border-radius: var(--radius-inner);
    background: color-mix(in srgb, var(--danger) 10%, transparent);
    border: 1px solid color-mix(in srgb, var(--danger) 30%, transparent);
    padding: 12px 14px;
    margin-bottom: 14px;
    font-size: 13px;
    line-height: 1.5;
  }
  ul {
    list-style: none;
    margin: 0 0 12px;
    padding: 0;
    display: grid;
    gap: 8px;
  }
  li {
    --tone: var(--neutral);
    display: grid;
    grid-template-columns: auto 1fr auto;
    align-items: start;
    gap: 12px;
    padding: 12px 14px;
    border-radius: var(--radius-inner);
    background: var(--surface-raised);
    border: 1px solid var(--border);
  }
  li[data-tone='ok'] { --tone: var(--ok); }
  li[data-tone='danger'] { --tone: var(--danger); }
  li[data-tone='info'] { --tone: var(--info); }
  .dot {
    width: 9px;
    height: 9px;
    margin-top: 5px;
    border-radius: 50%;
    background: var(--tone);
  }
  .body {
    min-width: 0;
  }
  .row {
    display: flex;
    flex-wrap: wrap;
    align-items: baseline;
    gap: 8px;
  }
  .row code {
    font-size: 12.5px;
  }
  .issue {
    font-weight: 600;
    font-size: 13px;
  }
  .title {
    color: var(--muted);
    font-size: 13px;
  }
  .detail {
    margin: 4px 0 0;
    color: var(--muted);
    font-family: var(--mono);
    font-size: 12px;
    overflow-wrap: anywhere;
  }
  .result {
    color: var(--tone);
    font-weight: 600;
    font-size: 12.5px;
    white-space: nowrap;
  }
  .message {
    margin: 0;
    color: var(--faint);
    font-size: 12.5px;
    overflow-wrap: anywhere;
  }
</style>
