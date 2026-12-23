export const wrapAngle = (angle: number) => Math.atan2(Math.sin(angle), Math.cos(angle));
export const nearestAngle = (angle: number, from: number) => from + wrapAngle(angle - from);

export class Spring {
    velocity = 0;

    value: number;

    constructor(value: number) {
        this.value = value;
    }

    snap(value: number) {
        this.value = value;
        this.velocity = 0;
    }

    settled(goal: number, error: number, speed = error) {
        return Math.abs(this.value - goal) <= error && Math.abs(this.velocity) <= speed;
    }

    step(goal: number, dt: number, time: number, rate = Infinity, error = 0.0001, speed = error) {
        if (this.settled(goal, error, speed)) {
            this.snap(goal);
            return;
        }
        if (dt <= 0) return;
        const w = 2 / time;
        const e = this.value - goal;
        const b = this.velocity + w * e;
        const q = Math.exp(-w * dt);
        const change = (e + b * dt) * q - e;
        const limited = Math.max(-rate * dt, Math.min(rate * dt, change));
        this.value += limited;
        this.velocity = limited === change ? (this.velocity - w * b * dt) * q : limited / dt;
        if (this.settled(goal, error, speed)) this.snap(goal);
    }

    constrain(min: number, max: number) {
        if (this.value <= min) {
            this.value = min;
            this.velocity = Math.max(0, this.velocity);
        }
        if (this.value >= max) {
            this.value = max;
            this.velocity = Math.min(0, this.velocity);
        }
    }
}
