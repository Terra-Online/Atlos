import type { Lang } from '@/locale';

type Labels = [elevation: string, mechanismPaths: string, landmarks: string, playMotion: string, waterLift: string, bridge: string];

export const legendLabels: Record<Lang, Labels> = {
    'en-US': ['Elevation', 'Mechanism paths', 'Landmarks', 'Motion', 'Lift platforms', 'Bridge'],
    'zh-CN': ['海拔', '机关轨迹', '地标', '播放运动', '升降台', '桥梁'],
    'zh-HK': ['海拔', '機關軌跡', '地標', '播放運動', '升降台', '橋樑'],
    'ja-JP': ['標高', '仕掛けの軌道', 'ランドマーク', '動き', '昇降台', '橋'],
    'ko-KR': ['고도', '장치 이동 경로', '랜드마크', '움직임', '승강대', '다리'],
    'ru-RU': ['Высота', 'Траектории механизмов', 'Ориентиры', 'Движение', 'Подъёмные платформы', 'Мост'],
    'es-ES': ['Altitud', 'Trayectorias de mecanismos', 'Hitos', 'Movimiento', 'Plataformas elevadoras', 'Puente'],
    'fr-FR': ['Altitude', 'Trajectoires des mécanismes', 'Repères', 'Animation', 'Plateformes élévatrices', 'Pont'],
    'de-DE': ['Höhe', 'Bewegungsbahnen der Mechanismen', 'Landmarken', 'Bewegung', 'Hebebühnen', 'Brücke'],
    'it-IT': ['Altitudine', 'Traiettorie dei meccanismi', 'Riferimenti', 'Movimento', 'Piattaforme elevatrici', 'Ponte'],
    'id-ID': ['Ketinggian', 'Lintasan mekanisme', 'Penanda', 'Gerakan', 'Platform pengangkat', 'Jembatan'],
    'pt-BR': ['Altitude', 'Trajetórias dos mecanismos', 'Referências', 'Movimento', 'Plataformas elevatórias', 'Ponte'],
    'th-TH': ['ระดับความสูง', 'เส้นทางการเคลื่อนที่ของกลไก', 'จุดสังเกต', 'การเคลื่อนไหว', 'แท่นยก', 'สะพาน'],
    'vi-VN': ['Cao độ', 'Quỹ đạo cơ cấu', 'Địa danh', 'Chuyển động', 'Bệ nâng', 'Cầu'],
    'ar-SA': ['الارتفاع', 'مسارات الآليات', 'المعالم', 'الحركة', 'منصات الرفع', 'جسر'],
    'ms-MY': ['Ketinggian', 'Laluan mekanisme', 'Mercu tanda', 'Gerakan', 'Pelantar angkat', 'Jambatan'],
    'pl-PL': ['Wysokość', 'Trajektorie mechanizmów', 'Punkty orientacyjne', 'Ruch', 'Platformy podnośne', 'Most'],
    'sv-SE': ['Höjd', 'Mekanismernas rörelsebanor', 'Landmärken', 'Rörelse', 'Lyftplattformar', 'Bro'],
    'el-GR': ['Υψόμετρο', 'Τροχιές μηχανισμών', 'Τοπόσημα', 'Κίνηση', 'Ανυψωτικές πλατφόρμες', 'Γέφυρα'],
    'hi-IN': ['ऊँचाई', 'तंत्रों के गति पथ', 'स्थलचिह्न', 'गति', 'उठाने वाले मंच', 'पुल'],
    'uk-UA': ['Висота', 'Траєкторії механізмів', 'Орієнтири', 'Рух', 'Підйомні платформи', 'Міст'],
    'tr-TR': ['Rakım', 'Mekanizma yörüngeleri', 'Simgeler', 'Hareket', 'Kaldırma platformları', 'Köprü'],
};
