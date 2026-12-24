import { AppConfig } from '../app/core/config/app-config';

export const environment: AppConfig = {
  apiBaseUrl: 'http://127.0.0.1:5001',
  paymentProvider: 'mock',
  otpProvider: 'firebase',
  enableCashOnDelivery: true,
  demoMode: false,
  adminEmails: [],
  firebase: {
    apiKey: 'emulator-only',
    authDomain: 'demo-makhanax.firebaseapp.com',
    projectId: 'demo-makhanax',
    storageBucket: 'demo-makhanax.appspot.com',
    messagingSenderId: '123456789',
    appId: '1:123456789:web:emulator'
  }
};
