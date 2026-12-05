const express = require('express');
const { createPushController } = require('../controllers/pushController');

function createPushRouter(controller = createPushController()) {
  const router = express.Router();
  router.post('/devices', controller.registerDevice);
  return router;
}

module.exports = createPushRouter();
module.exports.createPushRouter = createPushRouter;