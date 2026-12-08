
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

module.exports = api => {
  api.registerPlatform(PLUGIN, PLATFORM, MSpaPlatform);
};

class MSpaPlatform {
  constructor(log, config, api) {
    this.log = log;
    this.config = config;
    this.api = api;
    this.client = new MSpaClient(config);

    this.accessory = null;
    this.handler = null;
    this.device = null;
    this.restoredAccessories = [];
    this.refreshing = false;
    this.timer = null;

    api.on('didFinishLaunching', () => {
      this.refresh().catch(e =>
        this.log.error('MSpa : ' + e.message)
      );

      this.timer = setInterval(() => {
        this.refresh().catch(e =>
          this.log.warn('MSpa : ' + e.message)
        );
      }, Math.max(30, Number(config.pollInterval) || 60) * 1000);
    });

    api.on('shutdown', () => {
      if (this.timer) clearInterval(this.timer);
    });
  }

  configureAccessory(accessory) {
    this.restoredAccessories.push(accessory);
  }

  async discoverDevice() {
    const devices = await this.client.devices();

    if (!devices.length) {
      throw new Error('Aucun spa trouvé dans le compte MSpa.');
    }

    const wanted = String(this.config.deviceId || '');

    const device = wanted
      ? devices.find(d => String(d.device_id) === wanted)
      : devices[0];

    if (!device) {
      throw new Error('Spa introuvable dans le compte MSpa.');
    }

    this.device = device;
    this.setupAccessory(device);
  }

  setupAccessory(device) {
    const uuid = this.api.hap.uuid.generate(
      String(device.device_id)
    );

    this.accessory = this.restoredAccessories.find(
      a => a.UUID === uuid
    );

    if (this.accessory) {
      this.log.info('Accessoire MSpa existant retrouvé.');
    } else {
      this.accessory = new this.api.platformAccessory(
        device.device_alias || this.config.name || 'MSpa',
        uuid
      );

      this.api.registerPlatformAccessories(
        PLUGIN,
        PLATFORM,
        [this.accessory]
      );

      this.log.info('Nouvel accessoire MSpa enregistré.');
    }

    this.accessory.context.device = device;
    this.handler = new MSpaAccessory(
      this,
      this.accessory,
      device
    );
  }

  async refresh() {
    if (this.refreshing) return;
    this.refreshing = true;

    try {
      if (!this.device) {
        await this.discoverDevice();
      }

      const status = await this.client.status(this.device);

      this.accessory.context.status = status;
      this.handler.update(status);

    } finally {
      this.refreshing = false;
    }
  }
}

class MSpaClient {
  constructor(config) {
    this.config = config;

    const region = String(config.region || 'ROW').toUpperCase();
    this.base = API[region] || API.ROW;

    this.token = null;
    this.loginPromise = null;
    this.lastRequest = 0;
    this.requestQueue = Promise.resolve();
  }

  async throttle() {
    const next = this.requestQueue.then(async () => {
      const delay = Math.max(
        0,
        400 - (Date.now() - this.lastRequest)
      );

      if (delay) {
        await new Promise(resolve => setTimeout(resolve, delay));
      }

      this.lastRequest = Date.now();
    });

    this.requestQueue = next.catch(() => {});
    await next;
  }

  headers() {
    const alphabet =
      'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';

    let nonce = '';

    for (let i = 0; i < 32; i++) {
      nonce += alphabet[crypto.randomInt(alphabet.length)];
    }

    const ts = String(Math.floor(Date.now() / 1000));

    const sign = crypto.createHash('md5')
      .update(
        APP_ID + ',' + APP_SECRET + ',' + nonce + ',' + ts
      )
      .digest('hex')
      .toUpperCase();

    return {
      push_type: 'Android',
      authorization: this.token
        ? 'token ' + this.token
        : 'token',
      appid: APP_ID,
      nonce,
      ts,
      lan_code: 'de',
      sign,
      'content-type': 'application/json; charset=UTF-8',
      'accept-encoding': 'gzip',
      'user-agent': 'okhttp/4.9.0',
    };
  }

  async request(path, method = 'GET', body) {
    await this.throttle();

    const response = await fetch(this.base + path, {
      method,
      headers: this.headers(),
      body: body === undefined
        ? undefined
        : JSON.stringify(body),
      signal: AbortSignal.timeout(30000),
    });

    const raw = await response.text();

    let data;

    try {
      data = JSON.parse(raw);
    } catch {
      throw new Error('Réponse illisible du serveur MSpa.');
    }

    if (!response.ok) {
      throw new Error(
        'Erreur serveur MSpa : HTTP ' + response.status
      );
    }

    return data;
  }

  async login() {
    if (this.token) return;
    if (this.loginPromise) return this.loginPromise;

    this.loginPromise = (async () => {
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
        }
      );

      if (!result?.data?.token) {
        throw new Error(
          result?.message ||
          'Connexion MSpa refusée. Vérifie tes identifiants.'
        );
      }

      this.token = result.data.token;
    })();

    try {
      await this.loginPromise;
    } finally {
      this.loginPromise = null;
    }
  }

  async devices(retry = false) {
    await this.login();

    const result = await this.request(
      '/api/enduser/devices/'
    );

    if (Array.isArray(result?.data?.list)) {
      return result.data.list;
    }

    if (!retry) {
      this.token = null;
      await this.login();
      return this.devices(true);
    }

    throw new Error(
      'Impossible de récupérer la liste des spas.'
    );
  }

  async status(device, retry = false) {
    await this.login();

    const result = await this.request(
      '/api/device/thing_shadow/',
      'POST',
      {
        device_id: device.device_id,
        product_id: device.product_id,
      }
    );

    if (result?.data) {
      return result.data;
    }

    if (!retry) {
      this.token = null;
      await this.login();
      return this.status(device, true);
    }

    throw new Error('État du spa indisponible.');
  }

  async command(device, desired, retry = false) {
    await this.login();

    const result = await this.request(
      '/api/device/command',
      'POST',
      {
        device_id: device.device_id,
        product_id: device.product_id,
        desired: JSON.stringify({
          state: { desired },
        }),
      }
    );

    if (
      String(result?.message).toUpperCase() === 'SUCCESS'
    ) {
      return;
    }

    if (!retry) {
      this.token = null;
      await this.login();
      return this.command(device, desired, true);
    }

    throw new Error(
      result?.message || 'Commande MSpa non confirmée.'
    );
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
    info.setCharacteristic(
      C.Model,
      device.product_model || 'MSpa Wi-Fi Spa'
    );

    this.thermostat =
      accessory.getService(S.Thermostat) ||
      accessory.addService(
        S.Thermostat,
        'Température du spa'
      );

    this.thermostat
      .getCharacteristic(C.TemperatureDisplayUnits)
      .onGet(() => C.TemperatureDisplayUnits.CELSIUS);

    this.thermostat
      .getCharacteristic(C.CurrentTemperature)
      .onGet(() => this.readTemperature('water_temperature'));

    this.thermostat
      .getCharacteristic(C.TargetTemperature)
      .setProps({
        minValue: 20,
        maxValue: 40,
        minStep: 0.5,
      })
      .onGet(() =>
        this.readTemperature('temperature_setting')
      )
      .onSet(value =>
        this.send({
          temperature_setting:
            Math.round(Number(value) * 2),
        })
      );

    this.thermostat
      .getCharacteristic(C.CurrentHeatingCoolingState)
      .onGet(() =>
        this.flag('heater_state')
          ? C.CurrentHeatingCoolingState.HEAT
          : C.CurrentHeatingCoolingState.OFF
      );

    this.thermostat
      .getCharacteristic(C.TargetHeatingCoolingState)
      .setProps({
        validValues: [
          C.TargetHeatingCoolingState.OFF,
          C.TargetHeatingCoolingState.HEAT,
        ],
      })
      .onGet(() =>
        this.flag('heater_state')
          ? C.TargetHeatingCoolingState.HEAT
          : C.TargetHeatingCoolingState.OFF
      )
      .onSet(value =>
        this.setHeater(
          value === C.TargetHeatingCoolingState.HEAT
        )
      );

    this.switches = {};

    const switchNames = {
      filter_state: 'Filtration',
      bubble_state: 'Bulles',
      jet_state: 'Jets',
      ozone_state: 'Ozone',
      uvc_state: 'UV-C',
    };

    for (const [key, label] of Object.entries(switchNames)) {
      let service = accessory.getServiceById(
        S.Switch.UUID,
        key
      );

      if (!service) {
        service = accessory.addService(
          S.Switch,
          label,
          key
        );
      }

      service.getCharacteristic(C.On)
        .onGet(() => this.flag(key))
        .onSet(value =>
          this.setSwitch(key, Boolean(value))
        );

      this.switches[key] = service;
    }
  }

  raw(key) {
    return this.status[key] ??
      this.status.state?.[key];
  }

  flag(key) {
    const value = this.raw(key);

    if (value === undefined || value === null) {
      return false;
    }

    return Number(value) === 1;
  }

  readTemperature(key) {
    const raw = this.raw(key);

    if (raw === undefined || raw === null) {
      throw new Error(
        'Température MSpa momentanément indisponible.'
      );
    }

    const value = Number(raw);

    if (!Number.isFinite(value)) {
      throw new Error(
        'Valeur de température MSpa invalide.'
      );
    }

    return value / 2;
  }

  update(status) {
    this.status = status;

    const C = this.Characteristic;

    const water = this.raw('water_temperature');
    const target = this.raw('temperature_setting');

    if (water !== undefined && water !== null) {
      this.thermostat
        .getCharacteristic(C.CurrentTemperature)
        .updateValue(Number(water) / 2);
    }

    if (target !== undefined && target !== null) {
      this.thermostat
        .getCharacteristic(C.TargetTemperature)
        .updateValue(Number(target) / 2);
    }

    const heating = this.flag('heater_state');

    this.thermostat
      .getCharacteristic(C.CurrentHeatingCoolingState)
      .updateValue(
        heating
          ? C.CurrentHeatingCoolingState.HEAT
          : C.CurrentHeatingCoolingState.OFF
      );

    this.thermostat
      .getCharacteristic(C.TargetHeatingCoolingState)
      .updateValue(
        heating
          ? C.TargetHeatingCoolingState.HEAT
          : C.TargetHeatingCoolingState.OFF
      );

    for (const key of Object.keys(this.switches)) {
      if (this.raw(key) !== undefined) {
        this.switches[key]
          .getCharacteristic(C.On)
          .updateValue(this.flag(key));
      }
    }
  }

  async send(command) {
    await this.platform.client.command(
      this.device,
      command
    );

    setTimeout(() => {
      this.platform.refresh().catch(e =>
        this.platform.log.warn(
          'Actualisation MSpa : ' + e.message
        )
      );
    }, 1500);
  }

  async setHeater(on) {
    if (!on) {
      await this.send({ heater_state: 0 });
      return;
    }

    // La filtration doit fonctionner avant le chauffage.
    await this.platform.client.command(
      this.device,
      { filter_state: 1 }
    );

    await new Promise(resolve =>
      setTimeout(resolve, 1500)
    );

    await this.send({
      heater_state: 1,
      filter_state: 1,
    });
  }

  async setSwitch(key, on) {
    if (key === 'filter_state' && !on) {
      // Arrêt du chauffage avant l'arrêt de la filtration.
      await this.platform.client.command(
        this.device,
        { heater_state: 0 }
      );

      await this.send({ filter_state: 0 });
      return;
    }

    await this.send({
      [key]: on ? 1 : 0,
    });
  }
}
