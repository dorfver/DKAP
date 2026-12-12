"""Regression test of the customs reader on real ICEGATE copies (run at image build: python -m unittest discover -s test)."""
import os, sys, unittest
HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.join(HERE, '..', 'app'))
import server  # noqa: E402  (loads the config like the service)

PDF = os.path.join(HERE, 'pdf')
EXPECT = {
    '200004420062026INAJM6BE1220620261117.pdf': dict(doc_type='BOE', be_no='2000044', copy='OOC', containers=1, licences=0, mawb_no='027G637996'),
    '303769310082026INAJM6BE1110920261324.pdf': dict(doc_type='BOE', be_no='3037693', copy='OOC', containers=15, licences=0, mawb_no='EGLV091600396112'),
    '855634509042026INAJM6BE1090420261512.pdf': dict(doc_type='BOE', be_no='8556345', copy='OOC', containers=0, licences=21, licence_debit_duty=462.4),
    '904553827112026INNSA1SB22281120261057.pdf': dict(doc_type='SB', sb_no='9045538', copy='LEO', containers=1, fob_inr=5780915.45, dbk_claim=69371.0, rodtep_amt=40466.0, leo_no='44/189'),
    '941301609122026INAJM6SB21091220261132.pdf': dict(doc_type='SB', sb_no='9413016', copy='FIRST', containers=1),
    '948993711122026INAJM6SB22111220261355.pdf': dict(doc_type='SB', sb_no='9489937', copy='LEO', containers=1, rodtep_amt=13297.0),
}


class ReaderTest(unittest.TestCase):
    def test_copies(self):
        for name, exp in EXPECT.items():
            with self.subTest(name):
                d = server.read_pdf(open(os.path.join(PDF, name), 'rb').read())
                self.assertEqual(d['check'], 'OK')
                for k, v in exp.items():
                    got = len(d[k]) if k in ('containers', 'licences') else d.get(k)
                    self.assertEqual(got, v, k)
                for c in d['containers']:
                    self.assertEqual(c['iso_check'], 'OK')

    def test_not_a_pdf(self):
        with self.assertRaises(ValueError):
            server.read_pdf(b'hello')


if __name__ == '__main__':
    unittest.main()
