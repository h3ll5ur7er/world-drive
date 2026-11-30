/**
 * Default control bindings (data only). Owned by the integrator; consumed by
 * the input module (to read devices) and the UI (to render the controls help).
 */

export type Action =
  | 'throttle'
  | 'brake'
  | 'steerLeft'
  | 'steerRight'
  | 'clutch'
  | 'handbrake'
  | 'shiftUp'
  | 'shiftDown'
  | 'gear1'
  | 'gear2'
  | 'gear3'
  | 'gear4'
  | 'gear5'
  | 'gear6'
  | 'gearR'
  | 'gearN'
  | 'toggleEngine'
  | 'indicatorLeft'
  | 'indicatorRight'
  | 'hazard'
  | 'toggleLights'
  | 'horn'
  | 'cycleCamera'
  | 'lookBack'
  | 'reset'
  | 'cycleTransmission'
  | 'enterExit'
  | 'parking'
  | 'parkingBay'
  | 'pause';

export interface Binding {
  action: Action;
  label: string;
  /** KeyboardEvent.code values */
  keys: string[];
  /** human-readable gamepad control (standard mapping), '' if none */
  gamepad: string;
  group: 'Driving' | 'Gearbox' | 'Lights & signals' | 'View & game';
}

export const BINDINGS: Binding[] = [
  { action: 'throttle', label: 'Accelerate', keys: ['KeyW', 'ArrowUp'], gamepad: 'RT', group: 'Driving' },
  { action: 'brake', label: 'Brake', keys: ['KeyS', 'ArrowDown'], gamepad: 'LT', group: 'Driving' },
  { action: 'steerLeft', label: 'Steer left', keys: ['KeyA', 'ArrowLeft'], gamepad: 'Left stick', group: 'Driving' },
  { action: 'steerRight', label: 'Steer right', keys: ['KeyD', 'ArrowRight'], gamepad: 'Left stick', group: 'Driving' },
  { action: 'handbrake', label: 'Handbrake', keys: ['Space'], gamepad: 'A', group: 'Driving' },
  { action: 'clutch', label: 'Clutch (hold)', keys: ['ShiftLeft', 'ShiftRight'], gamepad: 'LB', group: 'Gearbox' },
  { action: 'shiftUp', label: 'Shift up', keys: ['KeyE'], gamepad: 'B', group: 'Gearbox' },
  { action: 'shiftDown', label: 'Shift down', keys: ['KeyQ'], gamepad: 'X', group: 'Gearbox' },
  { action: 'gear1', label: '1st gear', keys: ['Digit1'], gamepad: '', group: 'Gearbox' },
  { action: 'gear2', label: '2nd gear', keys: ['Digit2'], gamepad: '', group: 'Gearbox' },
  { action: 'gear3', label: '3rd gear', keys: ['Digit3'], gamepad: '', group: 'Gearbox' },
  { action: 'gear4', label: '4th gear', keys: ['Digit4'], gamepad: '', group: 'Gearbox' },
  { action: 'gear5', label: '5th gear', keys: ['Digit5'], gamepad: '', group: 'Gearbox' },
  { action: 'gear6', label: '6th gear', keys: ['Digit6'], gamepad: '', group: 'Gearbox' },
  { action: 'gearR', label: 'Reverse gear', keys: ['KeyR'], gamepad: '', group: 'Gearbox' },
  { action: 'gearN', label: 'Neutral', keys: ['KeyN', 'Digit0'], gamepad: '', group: 'Gearbox' },
  { action: 'cycleTransmission', label: 'Transmission: manual / auto-clutch / automatic', keys: ['KeyT'], gamepad: 'D-pad up', group: 'Gearbox' },
  { action: 'toggleEngine', label: 'Ignition (start / stop engine)', keys: ['KeyI'], gamepad: 'Start', group: 'Gearbox' },
  { action: 'indicatorLeft', label: 'Indicator left', keys: ['KeyZ', 'Comma'], gamepad: 'D-pad left', group: 'Lights & signals' },
  { action: 'indicatorRight', label: 'Indicator right', keys: ['KeyX', 'Period'], gamepad: 'D-pad right', group: 'Lights & signals' },
  { action: 'hazard', label: 'Hazard lights', keys: ['KeyV'], gamepad: 'D-pad down', group: 'Lights & signals' },
  { action: 'toggleLights', label: 'Headlights', keys: ['KeyL'], gamepad: '', group: 'Lights & signals' },
  { action: 'horn', label: 'Horn', keys: ['KeyH'], gamepad: 'L3', group: 'Lights & signals' },
  { action: 'enterExit', label: 'Get out of / into the car', keys: ['KeyF'], gamepad: 'RB', group: 'View & game' },
  { action: 'cycleCamera', label: 'Change camera', keys: ['KeyC'], gamepad: 'Y', group: 'View & game' },
  { action: 'lookBack', label: 'Look back (hold)', keys: ['KeyB'], gamepad: 'R3', group: 'View & game' },
  { action: 'reset', label: 'Reset car onto the road', keys: ['Backspace'], gamepad: 'Back', group: 'View & game' },
  { action: 'parking', label: 'Parallel parking practice (start / stop)', keys: ['KeyK'], gamepad: '', group: 'View & game' },
  { action: 'parkingBay', label: 'Reverse bay parking practice (start / stop)', keys: ['KeyJ'], gamepad: '', group: 'View & game' },
  { action: 'pause', label: 'Pause / menu', keys: ['Escape', 'KeyP'], gamepad: '', group: 'View & game' },
];

export function keyLabel(code: string): string {
  return code
    .replace(/^Key/, '')
    .replace(/^Digit/, '')
    .replace('ArrowUp', '↑')
    .replace('ArrowDown', '↓')
    .replace('ArrowLeft', '←')
    .replace('ArrowRight', '→')
    .replace('ShiftLeft', 'Shift')
    .replace('ShiftRight', 'Shift')
    .replace('Backspace', '⌫')
    .replace('Escape', 'Esc')
    .replace('Comma', ',')
    .replace('Period', '.');
}
