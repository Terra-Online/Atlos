import styles from './layers.module.scss';

export const facilityStyle = {
    rope: { color: styles.ropeColor, shape: 'triangle' },
    lift: { color: styles.liftColor, shape: 'circle' },
    waterLift: { color: styles.waterLiftColor, shape: 'triangle' },
    launch: { color: styles.mushroomColor, shape: 'square' },
    jumpMachine: { color: styles.jumpColor, shape: 'square' },
} as const;
