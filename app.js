'use strict';

const Homey = require('homey');

class WeishauptWtcApp extends Homey.App {
  async onInit() {
    this.log('Weishaupt WTC (local) has been initialised');
  }
}

module.exports = WeishauptWtcApp;
