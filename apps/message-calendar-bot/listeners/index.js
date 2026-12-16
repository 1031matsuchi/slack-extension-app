import { registerSetupUiListeners } from '../../../lib/slack-setup-ui.js';
import * as actions from './actions/index.js';
import * as events from './events/index.js';
import * as messages from './messages/index.js';
import * as views from './views/index.js';

export const registerListeners = (app) => {
  registerSetupUiListeners(app, {
    appName: 'message-calendar-bot',
    includeReminderOptions: false,
    includeSharedCalendars: true,
    serviceAccountCommand: '/mc-email',
  });
  events.register(app);
  actions.register(app);
  messages.register(app);
  views.register(app);
};
