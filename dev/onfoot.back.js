(() => {
  // put the walker next to the driver's door (as stored on getting out), facing the car
  const w = window.__game.session.walker;
  const d = window.__door;
  w.enter(d.x, d.z, d.h, d.y);
  for (let i = 0; i < 90; i++) w.update({ throttle: 0, brake: 0, clutch: 0, handbrake: 0, steer: 0, steerAnalog: false, lookX: 0, lookY: 0, lookBack: false }, 1 / 60);
  return JSON.stringify({ at: w.position });
})()
