# Text the server writes, in the viewer's language

The shell is translated in the browser (`frontend/src/i18n`). Text the server
writes into a stored record is not: the backend never learns the viewer's
language, and one record can be read by people in different languages. This
note is the rule for such text. F704 applied it to attention rows (Activity,
the pod inspector's Needs you list, Your Team).

## The rule

- **Store a key beside the English.** The writer keeps its English text in the
  field it always wrote (`title`, `detail`) and adds the same words as a key
  plus params (`i18n.title`, `i18n.detail` on `AttentionItem`). The shell
  renders the key in the viewer's language.
- **The English is the fallback, never a raw key.** A record written before the
  key, a key this build has no label for, a malformed ref, or a ref missing a
  param its label uses all show the stored English, never a raw `{{name}}`
  (`frontend/src/v2/utils/attentionText.ts`).
- **Only the server's own words get a key.** An agent's or a person's words (a
  decision card's title, a task title, a message, the ask on a hand-back) are a
  param or stay as stored. They are never translated.
- **A word the server would write in English inside a param is a nested key**
  (`{ key: 'aHandBack' }`, `{ key: 'durationDays', params: { count: 2 } }`).
  One level only. A duration is stored as its count, so each language words it.
- **A missing name is a sentence of its own, not a nested word.** A template
  spaces a name for Latin text (`{{requester}} 向 {{agent}} 提了请求`), and a
  nested Chinese word inside that spacing reads `有人 向 你的智能体`. So the
  writer picks a key for the names it has (`runRequestAskedBySomeone`,
  `handBackWaitingOnReviewer`).
- **The keys must read as the stored English.** Backend tests render each
  writer's keys with en.json (`backend/__tests__/utils/attentionTextEn.js`) and
  compare them with the `title` and `detail` it stored. Build the two from the
  same inputs where you can, as `handBackOverdueCopy.ts` and
  `stalledConnectCopy.ts` do.
- **A rewrite of the English without a key clears the old key**, since a key
  wins over the English in the shell (`$unset: { i18n: 1 }`).
- **The keys are a closed list**: the `AttentionTextKey` union in
  `backend/services/attentionText.ts`. `attentionTextCoverage.test.ts` fails on
  a key without an en or zh-CN label, a label without a key, a missing English
  plural form, or a form whose placeholders differ from the key's others.

## Lines the platform posts into a pod

The native runtime's stop lines (no turns left, the spend cap, a reply it
couldn't finish, a model that failed) are pod messages, and every member reads
them in their own language. F704 keys them in the message itself, all but one:
a native agent's model-failure line that carries the provider's reason posts
plain (below).

- **The English stays the message content.** Agents read it, and so does any
  client that doesn't know the key.
- **The key rides in the message payload** as `{ kind: 'kernel-line', line,
  params? }` (`kernelLinePayload` in `backend/services/nativeRuntimeService.ts`).
  `KERNEL_LINE_KEYS` maps each fixed English stop line to its key, and other
  text posts plain. The hosted model-failure line is built with its key and a
  `model` param directly.
- **The provider's words stay as written.** A native agent's model-failure line
  carries the provider's reason and no key. A hosted agent's carries only the
  model name, as a param.
- **The shell shows the key, else the content**
  (`frontend/src/v2/utils/kernelLineText.ts`), in the pod row, the thread and a
  thread chip's preview, and re-reads it when the language changes. A key this
  build doesn't know, or a line missing a param its label uses, shows the
  stored English. Only the params a label names reach i18next, and they go in
  its `replace` field, which it reads for interpolation only, so a param can't
  act as an i18next option even when a label names one (`{{lng}}`).

## Not covered yet

- **The Needs-you email stays English.** No recipient language is stored, so
  the email reads the English fields. Store a language on the account first.
