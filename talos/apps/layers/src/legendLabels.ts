import type { Lang } from '@/locale';

type Labels = [elevation: string, mechanismPaths: string, landmarks: string, playMotion: string, waterLift: string];

export const legendLabels: Record<Lang, Labels> = {
    'en-US': ['Elevation', 'Mechanism paths', 'Landmarks', 'Play motion', 'Lift platforms'],
    'zh-CN': ['海拔', '机关轨迹', '地标', '播放运动', '升降台'],
    'zh-HK': ['海拔', '機關軌跡', '地標', '播放運動', '升降台'],
    'ja-JP': ['標高', '仕掛けの軌道', 'ランドマーク', '動きを再生', '昇降台'],
    'ko-KR': ['고도', '장치 이동 경로', '랜드마크', '움직임 재생', '승강대'],
    'ru-RU': ['Высота', 'Траектории механизмов', 'Ориентиры', 'Воспроизвести движение', 'Подъёмные платформы'],
    'es-ES': ['Altitud', 'Trayectorias de mecanismos', 'Puntos de referencia', 'Reproducir movimiento', 'Plataformas elevadoras'],
    'fr-FR': ['Altitude', 'Trajectoires des mécanismes', 'Points de repère', 'Lancer l’animation', 'Plateformes élévatrices'],
    'de-DE': ['Höhe', 'Bewegungsbahnen der Mechanismen', 'Orientierungspunkte', 'Bewegung abspielen', 'Hebebühnen'],
    'it-IT': ['Altitudine', 'Traiettorie dei meccanismi', 'Punti di riferimento', 'Riproduci movimento', 'Piattaforme elevatrici'],
    'id-ID': ['Ketinggian', 'Lintasan mekanisme', 'Penanda lokasi', 'Putar gerakan', 'Platform pengangkat'],
    'pt-BR': ['Altitude', 'Trajetórias dos mecanismos', 'Pontos de referência', 'Reproduzir movimento', 'Plataformas elevatórias'],
    'th-TH': ['ระดับความสูง', 'เส้นทางการเคลื่อนที่ของกลไก', 'จุดสังเกต', 'เล่นการเคลื่อนไหว', 'แท่นยก'],
    'vi-VN': ['Cao độ', 'Quỹ đạo cơ cấu', 'Địa danh', 'Phát chuyển động', 'Bệ nâng'],
    'ar-SA': ['الارتفاع', 'مسارات الآليات', 'المعالم', 'تشغيل الحركة', 'منصات الرفع'],
    'ms-MY': ['Ketinggian', 'Laluan mekanisme', 'Mercu tanda', 'Mainkan gerakan', 'Pelantar angkat'],
    'pl-PL': ['Wysokość', 'Trajektorie mechanizmów', 'Punkty orientacyjne', 'Odtwórz ruch', 'Platformy podnośne'],
    'sv-SE': ['Höjd', 'Mekanismernas rörelsebanor', 'Landmärken', 'Spela upp rörelse', 'Lyftplattformar'],
    'el-GR': ['Υψόμετρο', 'Τροχιές μηχανισμών', 'Τοπόσημα', 'Αναπαραγωγή κίνησης', 'Ανυψωτικές πλατφόρμες'],
    'hi-IN': ['ऊँचाई', 'तंत्रों के गति पथ', 'स्थलचिह्न', 'गति चलाएँ', 'उठाने वाले मंच'],
    'uk-UA': ['Висота', 'Траєкторії механізмів', 'Орієнтири', 'Відтворити рух', 'Підйомні платформи'],
    'tr-TR': ['Rakım', 'Mekanizma yörüngeleri', 'Yer işaretleri', 'Hareketi oynat', 'Kaldırma platformları'],
};
