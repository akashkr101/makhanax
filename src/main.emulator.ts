import { bootstrapApplication } from '@angular/platform-browser';
import { initializeApp } from 'firebase/app';
import { connectAuthEmulator, getAuth } from 'firebase/auth';
import { connectFirestoreEmulator, getFirestore } from 'firebase/firestore';
import { appConfig } from './app/app.config';
import { AppShell } from './app/app-shell';
import { environment } from './environments/environment';

const app = initializeApp(environment.firebase);
connectAuthEmulator(getAuth(app), 'http://127.0.0.1:9099', { disableWarnings: true });
connectFirestoreEmulator(getFirestore(app), '127.0.0.1', 8081);

bootstrapApplication(AppShell, appConfig).catch((err) => console.error(err));
