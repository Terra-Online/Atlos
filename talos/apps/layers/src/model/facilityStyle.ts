import styles from '../styles/tokens.module.scss';

export const facilityStyle = {
    rope: { color: styles.ropeColor, dayColor: styles.ropeDayColor, shape: 'triangle' },
    lift: { color: styles.liftColor, shape: 'circle' },
    waterLift: { color: styles.waterLiftColor, dayColor: styles.waterLiftDayColor, shape: 'triangle' },
    launch: { color: styles.mushroomColor, shape: 'square' },
    jumpMachine: { color: styles.jumpColor, shape: 'square' },
    zipline: { color: styles.ziplineColor, shape: 'circle' },
} as const;
