import {
  ACTION_CANCEL_REGISTRATION,
  ACTION_CONFIRM_KEEP,
  ACTION_CONFIRM_REPLACE,
  ACTION_DELETE_EVENT,
  ACTION_REQUEST_DELETE,
  ACTION_SELECT_CALENDAR,
} from '../../services/registration-service.js';
import {
  confirmSimilarCallback,
  deleteEventCallback,
  requestDeleteCallback,
  selectCalendarCallback,
} from './calendar-actions.js';

export const register = (app) => {
  app.action(ACTION_SELECT_CALENDAR, (args) => selectCalendarCallback(args));
  app.action(ACTION_DELETE_EVENT, (args) => deleteEventCallback(args));
  app.action(ACTION_REQUEST_DELETE, (args) => requestDeleteCallback(args));
  app.action(ACTION_CONFIRM_REPLACE, (args) => confirmSimilarCallback(args));
  app.action(ACTION_CONFIRM_KEEP, (args) => confirmSimilarCallback(args));
  app.action(ACTION_CANCEL_REGISTRATION, (args) => confirmSimilarCallback(args));
};
