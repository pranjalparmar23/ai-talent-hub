/**
 * The words of the voice-recording agreement (Phase 8, task 12), kept apart from the
 * dialog so that they can be read, checked and changed in one place.
 *
 * The wording is Claude's draft, not legal advice: have it checked before real candidates
 * use it.
 *
 * WHEN YOU CHANGE THE WORDING, CHANGE `VOICE_CONSENT_VERSION` ON THE SERVER. The server
 * records which version each candidate agreed to; a new version asks everyone again. If
 * the words change and the version does not, people are held to text they never saw.
 */

export const CONSENT_TITLE = 'Answer by voice'

export const CONSENT_INTRO =
  'To turn your spoken answers into text, we need your OK to record them. Here is what happens:'

/** What happens to the recording and to what is said in it. One idea each. */
export const CONSENT_POINTS: readonly string[] = [
  'Your recording is sent to our server, and from there to Groq, a speech-to-text service, which turns it into text. Groq handles it under its own terms.',
  'We do not keep the recording.',
  'The text appears in your answer box. You can change it before you send it, just like a typed answer.',
  'We keep a few numbers about how you spoke, such as your pace, filler words and long pauses, so you can see them in your interview feedback. We keep only the numbers, not the words or the sound. Recruiters do not see them.',
]

export const CONSENT_CLOSING =
  'You can type your answers instead at any time. You can take this permission back whenever you like: that stops new recordings, and the answers you already gave, with their numbers, stay.'

export const AGREE_LABEL = 'Agree and continue'
export const DECLINE_LABEL = 'Not now'

/** They agreed to an older wording, so they are asked again. */
export const OUTDATED_NOTICE =
  'We have updated this wording since you last agreed. Please read it again.'

/** The wording changed while the dialog was open: the new one is on the screen now. */
export const CHANGED_NOTICE =
  'The wording was updated while you were reading. Please read it again, then choose “Agree and continue”.'

/** Nothing was saved. */
export const FAILED_NOTICE =
  'We could not save your choice. Please try again, or type your answer instead.'