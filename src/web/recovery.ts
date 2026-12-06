const messages: Record<string, string> = {
  pilot_paused: 'Preview only. New connections and calling are paused while phone acceptance testing is pending.',
  line_taken: 'This line already has a connector. Connect Chert again and choose another line.',
  line_occupied: 'This line already has a connector. Connect Chert again and choose another line.',
  line_busy: 'This line is handling a call. Wait for it to finish, then try again.',
  line_unavailable: 'This line is not available for calls right now. Check its status in Chert or choose another line.',
  already_paired: 'This connection is already paired to an app. Disconnect it before pairing another app.',
  pairing_expired: 'This app pairing expired. Choose your Kin again to create a new pairing.',
  pairing_revoked: 'This pairing has been disconnected. Connect Chert again to set it up.',
  not_paired: 'Finish pairing the calling app in Kindroid, then check the connection again.',
  pairing_required: 'Finish pairing the calling app in Kindroid, then check the connection again.',
  disconnect_before_repair: 'Disconnect this connection before choosing a different Kin or app.',
  allowance_exhausted: 'This line has no call minutes remaining. Check your allowance in Chert.',
  allowance_unknown: 'Your line allowance could not be verified. Check Chert before starting calls.',
  calls_paused: 'Your setup can be completed, but calls are paused for this connection.',
  connection_disabled: 'This connection is not ready for calls. Reconnect Chert to continue.',
  invalid_kin: 'Enter the selected Kin ID and its name.',
  invalid_voice: 'Choose an available call voice.',
  identity_mismatch: 'The app is attached to a different Kin. Attach only the Kin selected for this connection.',
  quiet_hours: 'Calls from your Kin are paused during your quiet hours.',
  outbound_disabled: 'Turn on calls from your Kin before requesting a callback.',
  cooldown: 'Your Kin called recently. Wait until the callback cooldown has ended.',
  daily_cap: 'Your Kin has reached the daily callback limit. Try again tomorrow.',
  no_minutes: 'This line has no call minutes remaining. Check your allowance in Chert.',
  call_in_progress: 'A call is already in progress. Finish it before starting another.',
  native_disabled: 'Native Kin voice is not available on this connection yet. Use the connector voice.',
  preview_unavailable: 'A preview of this voice is not available yet.',
  message_paused: 'Messaging is paused because the last reply could not finish. Contact support to review it before trying again; your message will not be sent to your Kin twice.',
  reconciliation_required: 'The last Kin reply is still being confirmed. Messages and calls are paused. If this persists, contact support to review the Kin chat before retrying.',
};

export function recoveryMessage(code: string | undefined): string | undefined {
  return code ? messages[code] : undefined;
}
