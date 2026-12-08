// Office setup the call review depends on. Change it here when staffing,
// hours or the phone tree change.

module.exports = {
  atsCustomerId: 1299,

  // Office extensions. Daniel (101) doesn't take calls, but his outbound
  // calls still count as a callback. hours: each person's shift (Eastern,
  // inside officeHours; leave it out for the full office day). Winter
  // hours from Dec 2026: Shelley 8:00-3:30, Steve 9:30-5:00, each with a
  // 30-minute lunch (Shelley's time is a placeholder until confirmed).
  staff: {
    101: { name: 'Daniel', takesCalls: false, briostackEmployeeId: '12883' },
    102: { name: 'Shelley', takesCalls: true, hours: ['08:00', '15:30'], lunch: ['12:00', '12:30'], briostackEmployeeId: '16195' },
    103: { name: 'Steve', takesCalls: true, hours: ['09:30', '17:00'], lunch: ['13:00', '13:30'], briostackEmployeeId: '16635' },
  },

  // Who gets the callback task. Steve leans new customers, Shelley current.
  assignee: { newCustomer: 103, currentCustomer: 102 },

  // Briostack task type for callback tasks ("Call"). The API only accepts
  // existing type IDs; tasks aren't created if this is empty.
  taskTypeId: 'CALL',

  // Slack user to tag in the owner's report so the self-DM notifies.
  ownerSlackId: 'U09LQDUPQTC',

  // Double-call method for new-customer callbacks: if the first call isn't
  // picked up, call again 30-60s later and leave a voicemail on the second.
  doubleCall: { unansweredUnderSec: 20, secondCallWithinSec: 180 },

  // Likely robocalls get no callback task: caller ID is only a town
  // ("ANDERSON SC"), every call from the number sat silent on the phone
  // menu for about a minute (an autodialer waiting for a "hello"), and the
  // number isn't in Briostack. They're listed in the owner's report
  // instead. Set to null to turn the rule off.
  robocall: { menuSecMin: 55, menuSecMax: 65 },

  // ATS queues, as they appear in /search callee_name. The phone tree sends
  // "press 1" to New Customers and "press 2" to Existing Customers.
  queues: {
    190: { name: 'Existing Customers', callerType: 'current' },
    191: { name: 'New Customers', callerType: 'new' },
    192: { name: 'Saturday Queue', callerType: null },
    193: { name: 'Simple Talk Direct', callerType: null },
  },

  officeHours: { start: '08:00', end: '17:00' },

  // Follow-up text to missed callers who aren't in Briostack and are still
  // owed a callback (see followUpText.js). mode: 'off' | 'preview' (list
  // them in Daniel's report, send nothing) | 'test' (send each text to
  // testPhone instead of the caller) | 'live'.
  textFollowUp: {
    mode: 'live',
    from: '+18282634804',
    testPhone: '+12708737343', // same test phone as lead-followup/config.json
    officePhone: '(828) 263-4804',
    signature: '-Daniel, Catchy Pest Solutions',
    // Skip anyone texting with us in ATS Texting within this many days.
    skipIfTextedWithinDays: 14,
    // Eastern, business days only.
    sendHours: ['08:00', '19:00'],
  },

  // Briostack's own automatic tasks (systemTasks.js): unsigned-agreement
  // reminders, expired agreements and failed auto payments. Each is acted on
  // (text/email/log), then closed. enabled: false turns the step off.
  systemTasks: {
    enabled: true,
    textFrom: '+18282634804',
    senderEmail: 'office@catchypestsolutions.com',
    officePhone: '(828) 263-4804',
    signedAs: 'Dan',
    portalUrl: 'https://catchypestsolutions.briostack.com/customer/',
    // Settings > Documents > Signatures: links stop working after 20 days.
    signingExpiresDays: 20,
    // Don't text the same customer another signing reminder within this many days.
    remindAgainAfterDays: 3,
    maxTasksPerRun: 30,
  },

  // Weekly trend in Monday's report compares the last N full weeks.
  weeklyTrendWeeks: 2,
};
