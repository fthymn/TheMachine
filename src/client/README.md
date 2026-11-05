# `@the-machine/client`

Typed client for The Machine's API. No dependencies; works in React Native, browsers and
Node 18+.

## Usage

```ts
import { MachineClient } from './client';

const machine = new MachineClient({
  baseUrl: 'http://10.0.2.2:3000', // host machine from an Android emulator
  token: process.env.API_TOKEN,
});

// One call for a home screen: project + team + active agents + room state
const workspace = await machine.getWorkspace(projectId);

// Talk to the team. @mentions route to specific agents.
const result = await machine.postMessage(projectId, {
  content: '@Sonnet draft the auth flow',
});
for (const turn of result.turns) {
  console.log(turn.agentName, turn.status, turn.message?.content);
  if (turn.speech) playAudio(machine.audioUrl(turn.speech.url));
}
```

## Voice

```ts
// Raw bytes, with the recording's own content type.
const { transcription, dispatched } = await machine.sendVoiceMessage(
  projectId,
  recordingBytes,
  'audio/m4a',
);

// Or confirm the transcript with the person before the agents act on it:
const { transcription: heard } = await machine.sendVoiceMessage(
  projectId, recordingBytes, 'audio/m4a', { transcribeOnly: 'true' },
);
```

## Live updates

React Native has no `EventSource`, so the factory is a parameter rather than an assumption.
Pass the browser constructor on web, or a polyfill's in React Native — which keeps the choice
of polyfill with the app that has to ship it.

```ts
// Browser
const unsubscribe = machine.subscribeToRoom(projectId, (url) => new EventSource(url), (event) => {
  switch (event.type) {
    case 'turn.delta':   appendToBubble(event.agentId, event.text); break;
    case 'turn.speech':  queueAudio(machine.audioUrl(event.url));   break;
    case 'turn.failed':  showError(event.agentId, event.error);     break;
  }
});

// React Native, e.g. with react-native-sse
// const unsubscribe = machine.subscribeToRoom(projectId, (url) => new RNEventSource(url), onEvent);

// Always unsubscribe on unmount: an abandoned stream holds a server connection open.
useEffect(() => unsubscribe, []);
```

Events arrive under their own SSE event names (`turn.delta`, `turn.speech`, …), not a generic
`message`, so the client registers one listener per type. A malformed frame is reported
through `onError` without tearing the subscription down.

## Errors

Every failure is a `MachineApiError` carrying the server's own message, the HTTP status and
the path. A `success: false` envelope is an error even when the status is 200, and a timeout
surfaces as status `408` rather than an unhandled abort.

```ts
import { MachineApiError } from './client';

try {
  await machine.getProject(id);
} catch (err) {
  if (err instanceof MachineApiError && err.status === 404) showNotFound();
  else throw err;
}
```

## Notes

- `audioUrl()` does **not** append the token. Clip ids are unguessable content hashes, and a
  secret in a media URL leaks into every proxy log that touches it.
- The default request timeout is 120s, because a dispatch waits on model providers.
- Pass `options.fetch` to inject a custom fetch for tests or instrumentation.
