// The voice service answers approvals with the same rules: spoken_answer() in voice-service/main.py.
// Both are tested against voice-service/tests/spoken_answers.json.
const YES = ['yes', 'yeah', 'yep', 'yup', 'sure', 'confirm', 'confirmed', 'approve', 'approved'];
const NO = ['no', 'nope', 'nah', 'not', 'never', "don't", 'dont', 'reject', 'rejected', 'deny', 'cancel', 'stop'];
// May come with a yes ("okay, go ahead and send it") but prove nothing alone
const FILLER = ['ok', 'okay', 'please', 'go', 'ahead', 'do', 'it', 'that', 'this', 'and', 'i', 'continue', 'proceed', 'send', 'submit', 'delete', 'open'];

/** true for a clear yes, false for any no, null when it could be something else */
export default function spokenAnswer(text) {
  const words = text.toLowerCase().replaceAll('’', "'").match(/[a-z']+/g) || [];
  if (words.some(word => NO.includes(word))) return false;
  const agrees = words.some(word => YES.includes(word)) || /\b(go ahead|do it)\b/.test(words.join(' '));
  return agrees && words.every(word => YES.includes(word) || FILLER.includes(word)) ? true : null;
}
