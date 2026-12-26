import { Routes } from '@angular/router';
import { HomeComponent } from './home/home.component';
import { InstaMergeComponent } from './insta-merge/insta-merge.component';
import { AudioLoopComponent } from './audio-loop/audio-loop.component';

export const routes: Routes = [
  { path: '', component: HomeComponent, title: 'Imagix Apps - InstaMerge & AudioLoop' },
  { path: 'insta-merge', component: InstaMergeComponent, title: 'InstaMerge — Imagix' },
  { path: 'audio-loop', component: AudioLoopComponent, title: 'AudioLoop — Imagix' },
  { path: '**', redirectTo: '' },
];
