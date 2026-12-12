import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { Viewer } from '@endfield-noclip/viewer/host';
import type { Anchor, Motion } from './motion';
import { advance, recording, type Transport } from './timeline';

export function useTimeline(
    viewer: Viewer,
    motion: Motion,
    replay: boolean,
    onRecord: (frames: Anchor[]) => void,
) {
    const [time, setTime] = useState(0);
    const [playing, setPlaying] = useState(false);
    const [rate, setRate] = useState(1);
    const [loop, setLoop] = useState(false);
    const [taking, setTaking] = useState(false);
    const clock = useRef<Transport>({ time: 0, rate: 1, loop: false, last: 0 });
    const take = useRef<ReturnType<typeof recording> | null>(null);

    function pause() {
        if (taking) return;
        viewer.cameraFrame = null;
        if (playing && replay) viewer.controls.cancelFlight();
        setPlaying(false);
    }

    function seek(seconds: number, move = replay) {
        clock.current.time = seconds;
        clock.current.last = performance.now();
        setTime(seconds);
        if (move) viewer.cutCamera(motion.sample(seconds));
    }

    function play() {
        const cursor = clock.current;
        if (motion.duration <= 0 || taking) return;
        seek(cursor.time >= motion.duration ? 0 : cursor.time);
        setPlaying(true);
        viewer.cameraFrame = (now) => {
            const wrapped = advance(cursor, now, motion.duration);
            if (replay) {
                const pose = motion.sample(cursor.time);
                if (wrapped) viewer.cutCamera(pose);
                else Object.assign(viewer.camera, pose);
            }
            setTime(cursor.time);
            if (cursor.time === motion.duration) {
                viewer.cameraFrame = null;
                if (replay) viewer.controls.cancelFlight();
                setPlaying(false);
            }
            return replay;
        };
    }

    function start() {
        viewer.controls.cancelFlight();
        const startTime = performance.now();
        const session = recording(viewer.camera, startTime);
        take.current = session;
        setTaking(true);
        setTime(0);
        let shown = startTime;
        viewer.cameraFrame = (now) => {
            session.push(now);
            if (now - shown >= 100) {
                shown = now;
                setTime((now - startTime) / 1000);
            }
            return false;
        };
    }

    function finish() {
        const session = take.current;
        if (!session) return;
        viewer.cameraFrame = null;
        take.current = null;
        session.push(performance.now());
        setTaking(false);
        seek(0, false);
        onRecord(session.frames);
    }

    useLayoutEffect(
        () => () => {
            viewer.cameraFrame = null;
        },
        [viewer],
    );

    useEffect(() => {
        if (!taking && !playing) return;
        const hide = () => {
            if (!document.hidden) return;
            if (taking) finish();
            else pause();
        };
        document.addEventListener('visibilitychange', hide);
        return () => document.removeEventListener('visibilitychange', hide);
    });

    return {
        playing,
        taking,
        time,
        play,
        pause,
        seek,
        start,
        finish,
        rate,
        loop,
        changeRate(value: number) {
            clock.current.rate = value;
            setRate(value);
        },
        toggleLoop() {
            clock.current.loop = !loop;
            setLoop(!loop);
        },
    };
}
