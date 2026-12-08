
'use strict';

const crypto = require('node:crypto');

const PLUGIN = 'homebridge-mspa';
const PLATFORM = 'MSpa';
const APP_ID = 'e1c8e068f9ca11eba4dc0242ac120002';
const APP_SECRET = '87025c9ecd18906d27225fe79cb68349';

const API = {
  ROW: 'https://api.iot.the-mspa.com',
  US: 'https://api.usiot.the-mspa.com',
  CH: 'https://api.mspa.mxchip.com.cn',
};

module.exports = (api) => {
  api.registerPlatform(PLUGIN, PLATFORM, MSpaPlatform);
};

class MSpaPlatform {
  constructor(log, config, api) {
    this.log = log;
    this.config = config;
    this.api = api;
    this.client = new MSpaClient(config);
    this.accessory = null;

    api.on('didFinishLaunching', () => {
      this.refresh().catch(e => log.error('MSpa : ' + e.message));
      this.timer = setInterval(() => {
        this.refresh().catch(e => log.warn('MSpa : ' + e.message));
      }, Math.max(30, Number(config.pollInterval) || 60) * 1000);
    });

    api.on('shutdown', () => clearInterval(this.timer));
  }

  async refresh() {
    const devices = await this.client.devices();
    if (!devices.length) throw new Error('Aucun spa trouvé.');

    const wanted = String(this.config.deviceId || '');
    const device = wanted
      ? devices.find(d => String(d.device_id) === wanted)
      : devices[0];

    if (!device) throw new Error('Spa introuvable.');

    if (!this.accessory) {
      const accessory = new this.api.platformAccessory(
        device.device_alias || this.config.name || 'MSpa',
        String(device.device_id)
      );
      accessory.context.device = device;
      this.accessory = accessory;
      this.api.registerPlatformAccessories(PLUGIN, PLATFORM, [accessory]);
      new MSpaAccessory(this, accessory, device);
    }

    const status = await this.client.status(device);
    this.accessory.context.status = status;
    this.accessory._mspa.update(status);
  }
}

class MSpaClient {
  constructor(config) {
    this.config = config;
    this.base = API[String(config.region || 'ROW').toUpperCase()];
    if (!this.base) throw new Error('Région inconnue.');
    this.token = null;
    this.last = 0;
  }

  async wait() {
    const delay = Math.max(0, 400 - (Date.now() - this.last));
    if (delay) await new Promise(r => setTimeout(r, delay));
    this.last = Date.now();
  }

  async request(path, method = 'GET', body, auth = true) {
    await this.wait();

    const nonce = crypto.randomBytes(8).toString('hex');
    const ts = String(Math.floor(Date.now() / 1000));
    const sign = crypto.createHash('md5')
      .update(APP_ID + APP_SECRET + nonce + ts)
      .digest('hex').toUpperCase();

    const headers = {
      push_type: 'android',
      appid: APP_ID,
      nonce,
      ts,
      lan_code: 'de',
      sign,
      'content-type': 'application/json',
      accept: 'application/json',
      'user-agent': 'okhttp/4.9.0',
    };

    if (auth && this.token) headers.authorization = this.token;

    const response = await fetch(this.base + path, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(15000),
    });

    const raw = await response.text();
    let data;
    try {
      data = JSON.parse(raw);
    } catch {
      throw new Error('Réponse illisible du serveur MSpa.');
    }

    if (!response.ok) {
      throw new Error('Erreur API MSpa : HTTP ' + response.status);
    }
    return data;
  }

  async login() {
    if (this.token) return;

    const result = await this.request(
      '/api/enduser/get_token/',
      'POST',
      {
        account: this.config.email,
        app_id: APP_ID,
        password: this.config.password,
        brand: '',
        registration_id: '',
        push_type: 'android',
        lan_code: 'EN',
        country: '',
      },
      false
    );

    if (!result?.data?.token) {
      throw new Error(result?.message || 'Connexion MSpa refusée.');
    }
    this.token = result.data.token;
  }

  async devices() {
    await this.login();
    const result = await this.request('/api/enduser/devices/');
    return result?.data?.list || [];
  }

  async status(device) {
    await this.login();
    const result = await this.request(
      '/api/device/thing_shadow/',
      'POST',
      {
        device_id: device.device_id,
        product_id: device.product_id,
      }
    );
    if (!result?.data) throw new Error('État du spa indisponible.');
    return result.data;
  }

  async command(device, desired) {
    await this.login();
    const result = await this.request(
      '/api/device/command',
      'POST',
      {
        device_id: device.device_id,
        product_id: device.product_id,
        desired: JSON.stringify({ state: { desired } }),
      }
    );

    if (String(result?.message).toUpperCase() !== 'SUCCESS') {
      throw new Error(result?.message || 'Commande non confirmée.');
    }
  }
}

class MSpaAccessory {
  constructor(platform, accessory, device) {
    this.platform = platform;
    this.accessory = accessory;
    this.device = device;
    this.Service = platform.api.hap.Service;
    this.Characteristic = platform.api.hap.Characteristic;
    this.status = accessory.context.status || {};

    const S = this.Service;
    const C = this.Characteristic;

    accessory.category = platform.api.hap.Categories.THERMOSTAT;

    const info = accessory.getService(S.AccessoryInformation);
    info.setCharacteristic(C.Manufacturer, 'MSpa');
    info.setCharacteristic(C.Model, 'MSpa Wi-Fi Spa');

    this.thermostat = accessory.getService(S.Thermostat)
      || accessory.addService(S.Thermostat, 'Température du spa');

    this.thermostat.getCharacteristic(C.TemperatureDisplayUnits)
      .onGet(() => C.TemperatureDisplayUnits.CELSIUS);

    this.thermostat.getCharacteristic(C.CurrentTemperature)
      .onGet(() => this.number('water_temperature'));

    this.thermostat.getCharacteristic(C.TargetTemperature)
      .setProps({ minValue: 20, maxValue: 40, minStep: 0.5 })
      .onGet(() => this.number('temperature_setting'))
      .onSet(value => this.send({
        temperature_setting: Math.round(Number(value) * 2),
      }));

    this.thermostat.getCharacteristic(C.CurrentHeatingCoolingState)
      .onGet(() => this.flag('heater_state')
        ? C.CurrentHeatingCoolingState.HEAT
        : C.CurrentHeatingCoolingState.OFF);

    this.thermostat.getCharacteristic(C.TargetHeatingCoolingState)
      .setProps({
        validValues: [
          C.TargetHeatingCoolingState.OFF,
          C.TargetHeatingCoolingState.HEAT,
        ],
      })
      .onGet(() => this.flag('heater_state')
        ? C.TargetHeatingCoolingState.HEAT
        : C.TargetHeatingCoolingState.OFF)
      .onSet(value => this.heater(
        value === C.TargetHeatingCoolingState.HEAT
      ));

    this.switches = {};

    for (const [key, label] of Object.entries({
      filter_state: 'Filtration',
      bubble_state: 'Bulles',
      jet_state: 'Jets',
      ozone_state: 'Ozone',
      uvc_state: 'UV-C',
    })) {
      const service = accessory.getService(label)
        || accessory.addService(S.Switch, label, key);

      service.getCharacteristic(C.On)
        .onGet(() => this.flag(key))
        .onSet(value => this.setSwitch(key, Boolean(value)));

      this.switches[key] = service;
    }

    accessory._mspa = this;
  }

  raw(key) {
    return this.status[key] ??
      this.status.state?.[key];
  }

  flag(key) {
    return Number(this.raw(key) || 0) === 1;
  }

  number(key) {
    const value = Number(this.raw(key));
    if (!Number.isFinite(value)) return 20;
    return value / 2;
  }

  update(status) {
    this.status = status;
    const C = this.Characteristic;

    const water = this.raw('water_temperature');
    const target = this.raw('temperature_setting');

    if (water !== undefined) {
      this.thermostat.getCharacteristic(C.CurrentTemperature)
        .updateValue(Number(water) / 2);
    }

    if (target !== undefined) {
      this.thermostat.getCharacteristic(C.TargetTemperature)
        .updateValue(Number(target) / 2);
    }

    const heating = this.flag('heater_state');

    this.thermostat.getCharacteristic(C.CurrentHeatingCoolingState)
      .updateValue(heating ? C.CurrentHeatingCoolingState.HEAT : C.CurrentHeatingCoolingState.OFF);

    this.thermostat.getCharacteristic(C.TargetHeatingCoolingState)
      .updateValue(heating ? C.TargetHeatingCoolingState.HEAT : C.TargetHeatingCoolingState.OFF);

    for (const key of Object.keys(this.switches)) {
      if (this.raw(key) !== undefined) {
        this.switches[key].getCharacteristic(C.On)
          .updateValue(this.flag(key));
      }
    }
  }

  async send(command) {
    await this.platform.client.command(this.device, command);
    setTimeout(() => {
      this.platform.refresh().catch(e =>
        this.platform.log.warn('Actualisation MSpa : ' + e.message)
      );
    }, 1200);
  }

  async heater(on) {
    if (on) {
      await this.send({ filter_state: 1 });
      await new Promise(r => setTimeout(r, 1500));
      await this.send({ heater_state: 1, filter_state: 1 });
    } else {
      await this.send({ heater_state: 0 });
    }
  }

  async setSwitch(key, on) {
    if (key === 'filter_state' && !on) {
      await this.send({ heater_state: 0, filter_state: 0 });
      return;
    }
    await this.send({ [key]: on ? 1 : 0 });
  }
}
