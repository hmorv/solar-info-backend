const express = require('express');
const { createAlarmsController } = require('../controllers/alarmsController');

function createAlarmsRouter(controller = createAlarmsController()) {
  const router = express.Router();
  router.post('/', controller.createAlarm);
  router.get('/limits', controller.getAlarmLimits);
  router.get('/:installationId', controller.getAlarmsByInstallation);
  router.patch('/:id', controller.updateAlarm);
  router.delete('/:id', controller.deleteAlarm);
  return router;
}

module.exports = createAlarmsRouter();
module.exports.createAlarmsRouter = createAlarmsRouter;